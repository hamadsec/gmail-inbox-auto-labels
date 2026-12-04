<div align="center">

# Gmail Inbox Auto Labels

**Your Inbox, grouped by who sent it, with a red flag on anyone pretending.**

[![Runs on Google Apps Script](https://img.shields.io/badge/runs_on-Google_Apps_Script-4285F4?logo=google&logoColor=white)](https://script.google.com)
[![No server](https://img.shields.io/badge/server-none-34A853)](#why-you-can-trust-it)
[![MIT License](https://img.shields.io/badge/license-MIT-9AA0A6)](LICENSE)

<img src="docs/hero.svg" alt="Each Inbox email gets a sender label, shown as a tidy Senders tree in the Gmail sidebar" width="100%">

</div>

Every email in your Inbox gets one label under **Senders/**: one per company, or one per person for addresses on Gmail, Outlook and similar providers. Archive an email and its label goes with it. So the Senders tree is always a live, grouped view of what's in your Inbox right now.

## How it works

<img src="docs/how-it-works.svg" alt="Every 30 minutes: ask Gmail what changed, match each email's label to the Inbox, delete empty labels, repeat" width="100%">

The script only asks Gmail what changed since the last run, using the [History API](https://developers.google.com/workspace/gmail/api/guides/sync), so each run is quick. Every step can run twice without changing anything, so an interrupted run simply picks up where the last one stopped.

## Spot the fake

<img src="docs/spoof-check.svg" alt="A genuine PayPal email passes Gmail's DMARC check and is labelled paypal.com; a forged one is labelled _unverified" width="100%">

Anyone can type any address into the "From" line. So the script only uses a sender's label when Gmail itself confirmed the email came from that domain. It reads the DMARC or DKIM result Gmail records in the `Authentication-Results` header when mail arrives.

- **Only Gmail's own verdict counts:** the topmost `mx.google.com` result. Fake verdicts a sender adds always sit below it.
- **Display names can't trick it.** `"security@paypal.com" <attacker@example.net>` is filed under `example.net`.
- **Mail you sent yourself is always trusted.**

## Why you can trust it

| | |
|---|---|
| 🏠 **Runs in your account** | An Apps Script project you own. No server, no third party, no outbound calls. |
| 🔑 **Two permissions** | Change labels (`gmail.modify`) and run on a timer (`script.scriptapp`), pinned in [`appsscript.json`](appsscript.json). It never sends or deletes email. |
| 📄 **One readable file** | [`Code.gs`](Code.gs) has no dependencies. Read it before you grant access. |
| 👀 **Two headers per email** | `From` and `Authentication-Results`. It never reads the subject or the body. |

## Install in 5 minutes

1. Open [script.google.com](https://script.google.com) → **New project** and name it *Gmail Inbox Auto Labels*.
2. **Services** (the **+** in the sidebar) → **Gmail API** → **Add**.
3. **Project Settings** (gear icon) → tick **Show "appsscript.json" manifest file in editor**.
4. Replace `appsscript.json` and `Code.gs` with this repo's [`appsscript.json`](appsscript.json) and [`Code.gs`](Code.gs), then save.
5. Choose `setup` in the function dropdown and click **Run**.
6. Approve the permissions. Google warns **"Google hasn't verified this app"**. That's expected, because you are the developer of your own copy. Click **Advanced → Go to Gmail Inbox Auto Labels (unsafe) → Allow**.

Done. `setup()` labels your Inbox and checks for changes every 30 minutes. Watch it work under **Executions**.

> **Big Inbox?** The first pass works in chunks of about 4½ minutes and saves its progress as it goes. Free Gmail accounts get about 90 minutes of automatic run time a day, so tens of thousands of emails can take a day or two. To speed it up, run `processEmails` by hand a few times.

<details>
<summary><b>Prefer the command line?</b></summary>

With [clasp](https://github.com/google/clasp): run `clasp create --type standalone --title "Gmail Inbox Auto Labels"`, then `clasp push`. Then run `setup` once from the editor to approve the permissions.
</details>

## Commands

Run these from the function dropdown in the editor:

| Command | What it does |
|---|---|
| `setup()` | Installs the timer, or reinstalls it after you change `TRIGGER_MINUTES`. Progress is kept. |
| `status()` | Shows where it's up to and when empty labels were last removed. |
| `rescan()` | Re-checks every email in the Inbox, e.g. after you change a setting. |
| `pruneEmptyLabels()` | Deletes empty sender labels now. This also happens on every run. |
| `uninstall()` | Removes the timer and every `Senders` label. Your emails are untouched. |

After `uninstall()`, delete the project and remove its access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

## Settings

Edit `CONFIG` at the top of `Code.gs`, then run `rescan()` so existing emails pick up the change.

| Setting | Default | What it does |
|---|---|---|
| `ROOT_LABEL` | `Senders` | The parent label. Change it before the first run. |
| `VERIFY_SENDERS` | `true` | Files unauthenticated mail under `_unverified`. |
| `GROUP_BY_ORG_DOMAIN` | `true` | Gives `email.amazon.com` and `amazon.com` one shared label. |
| `PERSONAL_DOMAINS` | gmail.com, outlook.com, … | Domains where each person gets their own label. |
| `LOCAL_PART_LABELS_BY_ORG` | `atlassian.net: jira, confluence` | Gives selected addresses their own label, e.g. `Senders/jira`. |
| `MULTI_PART_SUFFIXES` | co.uk, com.au, … | Keeps `shop.co.uk` from being grouped as `co.uk`. Add your country's if it's missing. |
| `TRIGGER_MINUTES` | `30` | How often to check: 1, 5, 10, 15 or 30. Run `setup()` after changing it. |
| `PRUNE_INTERVAL_HOURS` | `0` | Hours between empty-label cleanups. `0` means on every run. |
| `UNITS_PER_SECOND` | `100` | Top speed for Gmail calls. |
| `RETRIES` | `3` | When Gmail says "slow down", halve the speed and retry after 2, 4 and 8 seconds. |
| `RESUME_AFTER_MINUTES` | `2` | If Gmail still refuses, save progress and try again this soon, doubling the wait each time it happens again. Once that wait would reach 30 minutes, the regular timer takes over. |

## Good to know

- **Labels can lag by up to 30 minutes.** That's how often the script checks. Lower `TRIGGER_MINUTES` if you want a fresher view.
- **Mailing lists and forwarding** often break sender checks, so some genuine mail lands in `_unverified`. Set `VERIFY_SENDERS` to `false` if that's too noisy.
- **Domain grouping is approximate.** It uses the last two parts of a domain, or three for suffixes like `co.uk`. It doesn't use the full public-suffix list.
- **Gmail allows 10,000 labels per account.** If you're getting close, empty `PERSONAL_DOMAINS` to stop creating a label per person.
- **Existing labels are safe.** It only ever touches labels under `Senders/`, and it reuses one that's already there.
- **Gmail keeps about a week of history.** If the script is off longer than that, it rescans the Inbox. Emails archived during that gap may keep their old sender label.

## License

[MIT](LICENSE)
