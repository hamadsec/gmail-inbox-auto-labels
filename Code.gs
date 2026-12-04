  /**
   * Gmail Inbox Auto Labels
   *
   * Keeps exactly one sender label on every message in your Inbox:
   *
   *   Senders/amazon.com       companies, grouped by organisation domain
   *   Senders/jane@gmail.com   personal mail providers, one label per person
   *   Senders/_unverified      failed DMARC/DKIM: the From header may be forged
   *
   * The labels mirror the Inbox. Archive a message and its sender label is
   * removed; move it back and the label returns. On every run, sender labels
   * that no longer hold any message are deleted. Everything runs inside your own
   * Google account and nothing is sent anywhere else.
   *
   * Install:   Services → + → Gmail API, paste this file and appsscript.json,
   *            then run setup() once and approve the permissions.
   * Uninstall: run uninstall(). It deletes the Senders labels (your email is
   *            untouched) and the triggers.
   *
   * Limits worth knowing:
   *   - The first scan of a large Inbox can take several runs. Free Gmail
   *     accounts get ~90 minutes of trigger runtime per day; if the scan uses it
   *     up, it simply resumes the next day.
   *   - Mailing lists and forwarders often break DMARC, so some genuine mail
   *     lands in _unverified. Set VERIFY_SENDERS to false to turn this off.
   *   - Organisation domains are approximated (last two parts of the domain,
   *     three for suffixes like co.uk); add your country to MULTI_PART_SUFFIXES.
   */

  const CONFIG = {
    ROOT_LABEL: 'Senders',
    UNVERIFIED_LABEL: '_unverified',

    // Label mail whose sender Gmail could not authenticate as _unverified,
    // instead of filing a forged "paypal.com" under Senders/paypal.com.
    VERIFY_SENDERS: true,

    // email.amazon.com and amazon.com share one label.
    GROUP_BY_ORG_DOMAIN: true,

    TRIGGER_MINUTES: 30,
    PRUNE_INTERVAL_HOURS: 0,
    MAX_RUNTIME_MS: 4.5 * 60 * 1000, // Apps Script kills a run at 6 minutes
    CHECKPOINT_EVERY: 100, // messages between saved progress points

    // Gmail allows each user about 250 quota units per second. Staying well
    // under leaves room for your phone and other apps using the same mailbox.
    UNITS_PER_SECOND: 100,

    // When Gmail says "slow down": halve the pace and retry the same call this
    // many times (waiting 2, 4, 8 s). If Gmail still refuses, save progress and
    // resume in RESUME_AFTER_MINUTES instead of waiting for the next timer;
    // each further refusal in a row doubles that wait.
    RETRIES: 3,
    RESUME_AFTER_MINUTES: 2,

    // Senders on these domains get a label per address, not per domain.
    PERSONAL_DOMAINS: [
      'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
      'msn.com', 'yahoo.com', 'yahoo.co.uk', 'aol.com', 'icloud.com', 'me.com',
      'mac.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de',
      'mail.com', 'yandex.com', 'zoho.com', 'fastmail.com', 'hey.com',
    ],

    // Two-part public suffixes, so shop.co.uk groups as shop.co.uk, not co.uk.
    MULTI_PART_SUFFIXES: [
      'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au',
      'co.nz', 'co.jp', 'co.kr', 'co.in', 'co.il', 'co.za', 'com.pk', 'org.pk',
      'edu.pk', 'gov.pk', 'com.br', 'com.mx', 'com.tr', 'com.sg', 'com.my',
      'com.cn', 'com.hk', 'com.sa', 'com.eg',
    ],

    // Org domains where specific local parts (before @) get their own label
    // instead of sharing the org domain label.
    LOCAL_PART_LABELS_BY_ORG: {
      'atlassian.net': ['jira', 'confluence'],
    },
  };

  const STATE_KEY = 'STATE';
  const HANDLER = 'processEmails';
  const PRUNE_HANDLER = 'pruneEmptyLabels';
  const RESUME_HANDLER = 'resumeEmails';


  /* ---------- Entry points ---------- */

  /** Run once after installing. Safe to re-run: existing progress is kept. */
  function setup() {
    withLock_(() => {
      getLabels_().getOrCreate(CONFIG.ROOT_LABEL);
      if (!loadState_()) saveState_(newScanState_());
      deleteTriggers_();
      ScriptApp.newTrigger(HANDLER).timeBased()
        .everyMinutes(CONFIG.TRIGGER_MINUTES).create();
      console.log(`Installed: ${HANDLER} runs every ${CONFIG.TRIGGER_MINUTES} minutes.`);
    });
    processEmails();
  }

  /** Called by the trigger. Scans the Inbox first, then follows Gmail History. */
  function processEmails() {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(1000)) {
      console.log('Previous run still active; skipping.');
      return;
    }
    try {
      const deadline = Date.now() + CONFIG.MAX_RUNTIME_MS;
      const state = loadState_() || newScanState_();
      const labels = getLabels_();

      if (state.phase === 'scan') runScan_(state, deadline, labels);
      if (state.phase === 'history' && Date.now() < deadline) {
        runHistory_(state, deadline, labels);
      }

      const pruneIntervalMs = CONFIG.PRUNE_INTERVAL_HOURS * 60 * 60 * 1000;
      if (Date.now() < deadline && Date.now() - (state.lastPrunedAt || 0) >= pruneIntervalMs) {
        if (pruneEmptyLabels_(labels, deadline)) {
          state.lastPrunedAt = Date.now();
          saveState_(state);
        }
      }
      if (state.throttledRuns) {
        state.throttledRuns = 0;
        saveState_(state);
      }
    } catch (e) {
      // Hitting a limit is routine: progress is saved, so end the run quietly.
      // Anything else is a real error and is rethrown, so it shows on the
      // Executions page and in Google's failure emails.
      if (isDailyLimit_(e)) {
        console.warn(`Daily Google limit reached; the timer resumes once it resets. (${errorText_(e)})`);
      } else if (isTransient_(e)) {
        scheduleResume_(e);
      } else {
        throw e;
      }
    } finally {
      lock.releaseLock();
    }
  }

  /** Called by the one-off trigger that scheduleResume_() creates. */
  function resumeEmails() {
    deleteTriggers_([RESUME_HANDLER]);
    processEmails();
  }

  /**
   * Delete Senders/* labels that no longer hold any message. Runs periodically
   * inside processEmails(); safe to run by hand. The root label and non-sender
   * labels are never touched, and a deleted label is recreated if that sender
   * writes again.
   */
  function pruneEmptyLabels() {
    withLock_(() => pruneEmptyLabels_(getLabels_()));
  }

  function pruneEmptyLabels_(labels, deadline) {
    let removed = 0;
    for (const id of labels.senderIds()) {
      if (deadline && Date.now() >= deadline) return false;
      const info = gmail_(COST.labels, () => Gmail.Users.Labels.get('me', id));
      if (!info.messagesTotal) {
        gmail_(COST.write, () => Gmail.Users.Labels.remove('me', id));
        removed++;
      }
    }
    console.log(`Removed ${removed} empty sender labels.`);
    return true;
  }

  /** Re-scan the whole Inbox, e.g. after changing CONFIG. */
  function rescan() {
    withLock_(() => saveState_(newScanState_()));
    processEmails();
  }

  /** Remove the triggers and every Senders label. Your email is not touched. */
  function uninstall() {
    withLock_(() => {
      deleteTriggers_();
      const labels = getLabels_();
      const ids = labels.senderIds();
      const root = labels.find(CONFIG.ROOT_LABEL);
      if (root) ids.push(root);
      ids.forEach(id => gmail_(COST.write, () => Gmail.Users.Labels.remove('me', id)));
      PropertiesService.getScriptProperties().deleteProperty(STATE_KEY);
      console.log(`Uninstalled: removed ${ids.length} labels and the triggers.`);
    });
  }

  function status() {
    const triggers = ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction());
    const state = loadState_();
    console.log(`Sync triggers: ${triggers.filter(h => h === HANDLER).length}`);
    console.log(`Quick resume pending: ${triggers.includes(RESUME_HANDLER) ? 'yes' : 'no'}`);
    console.log(`Last pruned: ${state && state.lastPrunedAt ? new Date(state.lastPrunedAt).toISOString() : 'never'}`);
    console.log(JSON.stringify(state, null, 2));
  }


  /* ---------- Sync ---------- */

  /**
   * Phase 1: label every message currently in the Inbox.
   * The History ID is taken BEFORE the scan, so anything that changes while the
   * scan runs is replayed afterwards by phase 2.
   */
  function runScan_(state, deadline, labels) {
    while (Date.now() < deadline) {
      const options = { labelIds: ['INBOX'], maxResults: 500 };
      if (state.pageToken) options.pageToken = state.pageToken;
      const response = gmail_(COST.list, () => Gmail.Users.Messages.list('me', options));
      const ids = (response.messages || []).map(m => m.id);

      if (processIds_(ids, state, deadline, labels) < ids.length) return;

      if (!response.nextPageToken) {
        Object.assign(state, { phase: 'history', historyId: state.baseline, pageToken: null, index: 0 });
        saveState_(state);
        console.log('Inbox scan complete; following Gmail History from now on.');
        return;
      }
      Object.assign(state, { pageToken: response.nextPageToken, index: 0 });
      saveState_(state);
    }
  }

  /** Phase 2: reconcile only the messages whose Inbox state changed. */
  function runHistory_(state, deadline, labels) {
    while (Date.now() < deadline) {
      const options = {
        startHistoryId: state.historyId,
        maxResults: 500,
        historyTypes: ['messageAdded', 'labelAdded', 'labelRemoved'],
      };
      if (state.pageToken) options.pageToken = state.pageToken;

      let response;
      try {
        response = gmail_(COST.history, () => Gmail.Users.History.list('me', options));
      } catch (e) {
        if (!isNotFound_(e)) throw e;
        // Gmail keeps history for about a week; past that, a rescan is the
        // documented recovery.
        console.warn('History ID expired; rescanning the Inbox.');
        saveState_(newScanState_());
        return;
      }

      const ids = inboxChanges_(response.history || []);
      if (processIds_(ids, state, deadline, labels) < ids.length) return;
      if (response.nextPageToken) {
        Object.assign(state, { pageToken: response.nextPageToken, index: 0 });
        saveState_(state);
        continue;
      }
      // Only advance the History ID once every page has been applied.
      Object.assign(state, { historyId: String(response.historyId), pageToken: null, index: 0 });
      saveState_(state);
      return;
    }
  }

  /** Message IDs from a history page whose INBOX label may have changed. */
  function inboxChanges_(history) {
    const ids = new Set();
    for (const record of history) {
      for (const item of record.messagesAdded || []) {
        // Skips drafts and sent mail, which generate many messageAdded events.
        const labelIds = item.message.labelIds;
        if (!labelIds || labelIds.includes('INBOX')) ids.add(item.message.id);
      }
      for (const item of (record.labelsAdded || []).concat(record.labelsRemoved || [])) {
        if ((item.labelIds || []).includes('INBOX')) ids.add(item.message.id);
      }
    }
    return Array.from(ids); // insertion order, so a resumed page lines up
  }

  /**
   * Reconciles ids[state.index..], saving progress as it goes. Returns how far
   * it got. A message that fails for a permanent reason is logged and skipped,
   * so one bad message can never stall the sync; a rate-limit error stops the
   * run and the next run resumes at that message.
   */
  function processIds_(ids, state, deadline, labels) {
    const batch = newBatch_();
    const checkpoint = i => {
      batch.flush();
      state.index = i;
      saveState_(state);
    };

    let i = state.index || 0;
    for (; i < ids.length && Date.now() < deadline; i++) {
      try {
        reconcile_(ids[i], labels, batch);
      } catch (e) {
        if (isTransient_(e)) {
          checkpoint(i);
          throw e;
        }
        console.warn(`Skipping message ${ids[i]}: ${errorText_(e)}`);
      }
      if ((i + 1) % CONFIG.CHECKPOINT_EVERY === 0) checkpoint(i + 1);
    }
    checkpoint(i);
    return i;
  }
  
  /** Make one message's sender labels match its current Inbox state. */
  function reconcile_(id, labels, batch) {
    let message;
    try {
      message = gmail_(COST.read, () => Gmail.Users.Messages.get('me', id, {
        format: 'metadata',
        metadataHeaders: ['From', 'Authentication-Results'],
      }));
    } catch (e) {
      if (isNotFound_(e)) return; // deleted since the change was recorded
      throw e;
    }

    const labelIds = message.labelIds || [];
    const current = labelIds.filter(l => labels.isSender(l));
    const wanted = labelIds.includes('INBOX')
      ? labels.getOrCreate(senderLabelName_(message))
      : null;

    const add = wanted && !current.includes(wanted) ? [wanted] : [];
    const remove = current.filter(l => l !== wanted);
    if (add.length || remove.length) batch.add(id, add, remove);
  }


  /* ---------- Sender identity ---------- */

  function senderLabelName_(message) {
    const root = CONFIG.ROOT_LABEL + '/';
    const email = parseFrom_(headers_(message, 'From')[0]);
    if (!email) return root + CONFIG.UNVERIFIED_LABEL;

    const [localPart, domain] = email.split('@');
    if (CONFIG.VERIFY_SENDERS && !isAuthenticated_(message, domain)) {
      return root + CONFIG.UNVERIFIED_LABEL;
    }
    const org = orgDomain_(domain);
    const localLabels = CONFIG.LOCAL_PART_LABELS_BY_ORG[org];
    if (localLabels && localLabels.includes(localPart)) {
      return root + localPart;
    }
    if (CONFIG.PERSONAL_DOMAINS.includes(domain)) return root + email;
    return root + (CONFIG.GROUP_BY_ORG_DOMAIN ? org : domain);
  }

  /**
   * The address in a From header, lowercased. Uses the LAST <...> so a display
   * name such as "security@paypal.com <attacker@evil.test>" can't win.
   */
  function parseFrom_(value) {
    if (!value) return null;
    const angle = value.match(/<([^<>]*)>\s*$/);
    const text = (angle ? angle[1] : value).toLowerCase();
    const match = text.match(/[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/);
    return match ? match[0] : null;
  }

  /**
   * True when Gmail's own Authentication-Results show DMARC or DKIM passing for
   * the From domain's organisation. Only the topmost mx.google.com header is
   * read: Gmail prepends it, and headers further down came from the sender.
   */
  function isAuthenticated_(message, fromDomain) {
    if ((message.labelIds || []).includes('SENT')) return true; // your own mail
    const results = headers_(message, 'Authentication-Results')
      .find(v => /^\s*mx\.google\.com\s*;/i.test(v));
    if (!results) return false;

    const org = orgDomain_(fromDomain);
    return results.split(';').some(part => {
      const m = part.match(/\b(?:dmarc|dkim)=pass\b.*?header\.(?:from|i|d)=([^\s;)]+)/is);
      return m && orgDomain_(m[1].split('@').pop().toLowerCase()) === org;
    });
  }

  function orgDomain_(domain) {
    const parts = domain.split('.');
    const take = CONFIG.MULTI_PART_SUFFIXES.includes(parts.slice(-2).join('.')) ? 3 : 2;
    return parts.slice(-take).join('.');
  }

  function headers_(message, name) {
    const wanted = name.toLowerCase();
    return ((message.payload && message.payload.headers) || [])
      .filter(h => h.name && h.name.toLowerCase() === wanted)
      .map(h => String(h.value || ''));
  }


  /* ---------- Labels and batching ---------- */

  /**
   * One Labels.list per run instead of one per message. Lookups are
   * case-insensitive because Gmail treats "Senders/Amazon.com" and
   * "Senders/amazon.com" as the same name and refuses to create the second.
   */
  function getLabels_() {
    const prefix = (CONFIG.ROOT_LABEL + '/').toLowerCase();
    let byName;
    let senderIds;

    const load = () => {
      byName = new Map();
      senderIds = new Set();
      for (const label of gmail_(COST.labels, () => Gmail.Users.Labels.list('me')).labels || []) {
        const key = label.name.toLowerCase();
        byName.set(key, label.id);
        if (key.startsWith(prefix)) senderIds.add(label.id);
      }
    };
    load();

    return {
      isSender: id => senderIds.has(id),
      senderIds: () => Array.from(senderIds),
      find: name => byName.get(name.toLowerCase()) || null,
      getOrCreate(name) {
        const key = name.toLowerCase();
        if (!byName.has(key)) {
          try {
            const label = gmail_(COST.write, () => Gmail.Users.Labels.create({
              name,
              labelListVisibility: 'labelShow',
              messageListVisibility: 'show',
            }, 'me'));
            byName.set(key, label.id);
            if (key.startsWith(prefix)) senderIds.add(label.id);
          } catch (e) {
            load(); // created by another run, or under a name Gmail treats as equal
            if (!byName.has(key)) throw e;
          }
        }
        return byName.get(key);
      },
    };
  }
  
  /**
   * Groups identical label changes. batchModify costs ten times a single
   * modify, so it only pays off for a group of 10+ messages; during the first
   * scan most senders have one or two, and batching those is what blew the
   * per-user quota in the first release.
   */
  function newBatch_() {
    const groups = new Map();
    return {
      add(id, add, remove) {
        const key = add.join(',') + '|' + remove.slice().sort().join(',');
        if (!groups.has(key)) groups.set(key, { add, remove, ids: [] });
        groups.get(key).ids.push(id);
      },
      flush() {
        for (const group of groups.values()) {
          const change = {};
          if (group.add.length) change.addLabelIds = group.add;
          if (group.remove.length) change.removeLabelIds = group.remove;

          if (group.ids.length * COST.write < COST.batch) {
            group.ids.forEach(id =>
              gmail_(COST.write, () => Gmail.Users.Messages.modify(change, 'me', id)));
            continue;
          }
          for (let i = 0; i < group.ids.length; i += 1000) {
            const body = Object.assign({ ids: group.ids.slice(i, i + 1000) }, change);
            gmail_(COST.batch, () => Gmail.Users.Messages.batchModify(body, 'me'));
          }
        }
        groups.clear();
      },
    };
  }

  
  /* ---------- Quota pacing ---------- */

  // Gmail's price per call, in quota units.
  const COST = { profile: 1, labels: 1, history: 2, read: 5, list: 5, write: 5, batch: 50 };

  let bucket_ = null;

  /**
   * Runs one Gmail call, first waiting if needed so the run never spends more
   * than the current pace (at most CONFIG.UNITS_PER_SECOND). If Gmail still
   * says "slow down", the pace is halved and the same call retried after 2, 4,
   * 8 s; each success nudges the pace back up. A daily limit is never retried.
   */
  function gmail_(units, call) {
    const max = CONFIG.UNITS_PER_SECOND;
    if (!bucket_) bucket_ = { rate: max, tokens: max, at: Date.now() };
    for (let attempt = 1; ; attempt++) {
      waitForBudget_(units);
      try {
        const result = call();
        bucket_.rate = Math.min(max, bucket_.rate + 1);
        return result;
      } catch (e) {
        if (!isTransient_(e) || isDailyLimit_(e) || attempt > CONFIG.RETRIES) throw e;
        const wait = 2000 * 2 ** (attempt - 1);
        bucket_.rate = Math.max(5, bucket_.rate / 2);
        console.warn(`Gmail said slow down; retrying in ${wait / 1000}s at ` +
          `${bucket_.rate} units/s. (${errorText_(e)})`);
        Utilities.sleep(wait);
        bucket_.tokens = 0;
        bucket_.at = Date.now();
      }
    }
  }

  function waitForBudget_(units) {
    const now = Date.now();
    const rate = bucket_.rate;
    bucket_.tokens = Math.min(rate, bucket_.tokens + ((now - bucket_.at) / 1000) * rate);
    bucket_.at = now;
    if (bucket_.tokens < units) {
      Utilities.sleep(Math.ceil(((units - bucket_.tokens) / rate) * 1000));
      bucket_.tokens = units;
      bucket_.at = Date.now();
    }
    bucket_.tokens -= units;
  }

  /**
   * After the in-run retries are used up, resume soon with a one-off trigger
   * rather than waiting for the regular timer. Each refusal in a row doubles
   * the wait; once it would be no sooner than the timer, the timer takes over.
   */
  function scheduleResume_(e) {
    const state = loadState_();
    const strikes = state ? (state.throttledRuns || 0) + 1 : 1;
    if (state) {
      state.throttledRuns = strikes;
      saveState_(state);
    }
    const minutes = CONFIG.RESUME_AFTER_MINUTES * 2 ** (strikes - 1);
    const pending = ScriptApp.getProjectTriggers()
      .some(t => t.getHandlerFunction() === RESUME_HANDLER);
    if (pending || minutes >= CONFIG.TRIGGER_MINUTES) {
      console.warn(`Gmail still says slow down; resuming on the next timer run. (${errorText_(e)})`);
      return;
    }
    ScriptApp.newTrigger(RESUME_HANDLER).timeBased().after(minutes * 60 * 1000).create();
    console.warn(`Gmail still says slow down; resuming in ${minutes} min. (${errorText_(e)})`);
  }

  
  /* ---------- Helpers ---------- */

  function newScanState_() {
    return {
      phase: 'scan',
      baseline: String(gmail_(COST.profile, () => Gmail.Users.getProfile('me')).historyId),
      historyId: null,
      pageToken: null,
      index: 0,
      lastPrunedAt: 0,
    };
  }

  function loadState_() {
    const raw = PropertiesService.getScriptProperties().getProperty(STATE_KEY);
    return raw ? JSON.parse(raw) : null;
  }

  function saveState_(state) {
    PropertiesService.getScriptProperties().setProperty(STATE_KEY, JSON.stringify(state));
  }

  function deleteTriggers_(handlers = [HANDLER, PRUNE_HANDLER, RESUME_HANDLER]) {
    ScriptApp.getProjectTriggers()
      .filter(t => handlers.includes(t.getHandlerFunction()))
      .forEach(t => ScriptApp.deleteTrigger(t));
  }
  
  function withLock_(fn) {
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      return fn();
    } finally {
      lock.releaseLock();
    }
  }
  
  function errorText_(e) {
    return String((e && e.message) || e);
  }
  
  function isNotFound_(e) {
    return /not found|\b404\b/i.test(errorText_(e));
  }

  /** A per-day limit: retrying today won't help, so the run just ends. */
  function isDailyLimit_(e) {
    return /for one day|daily limit|dailyLimitExceeded/i.test(errorText_(e));
  }

  function isTransient_(e) {
    const pattern = new RegExp([
      'rate limit', 'quota', 'too many', 'backend error', 'internal error',
      'unavailable', 'timed? ?out', '\\b(429|50[0-4])\\b',
    ].join('|'), 'i');
    return pattern.test(errorText_(e));
  }
