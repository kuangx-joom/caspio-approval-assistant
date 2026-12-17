# Caspio Approval Assistant

A Chrome extension that streamlines the Caspio approval workflow. Instead of manually switching between external vendor pages and Caspio to submit each approval, this extension lets you review vendors in a continuous flow — make your decision on the vendor's page, and the extension saves it to Caspio in the background, verifies it, and keeps a downloadable review log.

**Current version: 2.0.0** · A formatted version of this guide is available in [`manual.html`](manual.html).

---

## Table of Contents

- [Overview](#overview)
- [Installation](#installation)
  - [Step 1: Download the Extension](#step-1-download-the-extension)
  - [Step 2: Open Chrome Extensions Page](#step-2-open-chrome-extensions-page)
  - [Step 3: Enable Developer Mode](#step-3-enable-developer-mode)
  - [Step 4: Load the Extension](#step-4-load-the-extension)
  - [Step 5: Verify Installation](#step-5-verify-installation)
  - [Updating to a New Version](#updating-to-a-new-version)
- [How It Works](#how-it-works)
- [Usage Guide](#usage-guide)
  - [Starting a Review Session](#starting-a-review-session)
  - [Making Approval Decisions](#making-approval-decisions)
  - [Duplicate History](#duplicate-history)
  - [Skipping a Vendor](#skipping-a-vendor)
  - [When a Vendor Page Does Not Load or Is Not the Current One](#when-a-vendor-page-does-not-load-or-is-not-the-current-one)
  - [Stopping a Review Session](#stopping-a-review-session)
  - [Completing All Reviews](#completing-all-reviews)
  - [Checking Results on the Caspio Page](#checking-results-on-the-caspio-page)
  - [Retrying Failed Decisions](#retrying-failed-decisions)
  - [Review Log (CSV)](#review-log-csv)
- [Approval Options](#approval-options)
- [Toolbar Reference (Vendor Page)](#toolbar-reference-vendor-page)
- [Status Bar Reference (Caspio Page)](#status-bar-reference-caspio-page)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [For Developers](#for-developers)
- [Changelog](#changelog)

---

## Overview

When working in Caspio, you often need to:

1. Click a vendor link (e.g., an Amazon seller page) to review their information
2. Go back to Caspio
3. Click **Edit** on that row
4. Select an approval status from the dropdown
5. Click **Update**
6. Repeat for the next vendor

**This extension automates steps 2–5 entirely.** You simply click through vendor pages and make your decisions — the extension queues the Caspio updates and executes them in the background.

### Key features

- **Continuous review** — an approval toolbar on every vendor page; one click saves the decision and opens the next vendor.
- **Duplicate history at a glance** — the Caspio *Duplicates: what happened before* column (e.g. `PHONE_DUP x2 -> 1 approved, 1 declined`) is shown prominently on each vendor page.
- **Fast background saving** — decisions are sent straight to the Caspio server, up to 3 at a time, so Caspio keeps up with fast reviewers.
- **Verified saves** — every decision is checked against the value Caspio actually stored; failures are retried automatically and can be resubmitted with one click.
- **Progress you can see** — a pending counter on the vendor toolbar, a large status bar at the top of the Caspio page, and ✓ / ✗ marks on each Caspio row.
- **Review log (CSV)** — every decision and its result is logged and downloaded automatically when a session ends.

### Before vs. After

| Without Extension | With Extension |
|---|---|
| Open vendor page | Open vendor page |
| Review vendor | Review vendor (duplicate history shown on top) |
| Switch back to Caspio | Click approval button on the toolbar |
| Click Edit | *(automatically navigates to next vendor)* |
| Select approval value | |
| Click Update | |
| Click next vendor link | |

---

## Installation

### Step 1: Download the Extension

Download or clone the extension folder to your computer. The folder should contain the following files:

```
Caspio/
├── manifest.json
├── background.js
├── caspio-content.js
├── target-content.js
├── overlay.css
├── manual.html          (user manual)
├── README.md
├── screenshots/         (images used by this guide)
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

> **Note:** Remember the location of this folder — you will need it in Step 4.

### Step 2: Open Chrome Extensions Page

Open Google Chrome and navigate to the extensions management page by either:

- Typing `chrome://extensions` in the address bar and pressing **Enter**, or
- Clicking the three-dot menu (**⋮**) → **Extensions** → **Manage Extensions**

<!-- Screenshot: Chrome address bar with chrome://extensions -->
`[Screenshot: chrome-extensions-page.png]`

### Step 3: Enable Developer Mode

In the top-right corner of the extensions page, toggle the **Developer mode** switch to the **ON** position.

<!-- Screenshot: Developer mode toggle highlighted -->
`[Screenshot: developer-mode-toggle.png]`

### Step 4: Load the Extension

1. Click the **Load unpacked** button that appears in the top-left area after enabling Developer mode.
2. In the file browser dialog, navigate to and select the **Caspio** folder (the one containing `manifest.json`).
3. Click **Select Folder**.

<!-- Screenshot: Load unpacked button highlighted -->
`[Screenshot: load-unpacked-button.png]`

### Step 5: Verify Installation

After loading, the extension should appear in your extensions list with the name **Caspio Approval Assistant** and version **1.6.0**. Verify that:

- The extension is shown as enabled (toggle is blue/on)
- No error messages are displayed

<!-- Screenshot: Extension loaded successfully in the list -->
`[Screenshot: extension-loaded.png]`

> **Tip:** Pin the extension to your Chrome toolbar (puzzle icon → pin next to **Caspio Approval Assistant**). Clicking the pinned icon downloads the review log for the last 14 days — see [Review Log (CSV)](#review-log-csv).

The extension uses these Chrome permissions: `storage` / `unlimitedStorage` (queue and review log), `tabs` / `scripting` / `webNavigation` (coordinating the Caspio and vendor tabs, and noticing when a vendor page fails to load), and `downloads` (saving the review log CSV to your Downloads folder).

### Updating to a New Version

1. Replace the **whole extension folder** with the new version. (v2.0.0 adds the `shared/` and `caspio/` folders and removes `caspio-content.js` and `overlay.css`, so copying single files is not enough.)
2. Go to `chrome://extensions` and click **Reload** (circular arrow) on the **Caspio Approval Assistant** card.
3. **Refresh the Caspio page** (F5). Pages that were open before the reload keep running the old script until refreshed.
4. Start a new review session by clicking a vendor link — sessions started before the update do not carry the new data (e.g. duplicate history).

Decisions that were still waiting to be saved are kept across updates and are processed once the Caspio page is refreshed. A review session that is running while the extension is reloaded is ended (its log is still exported); start a new one from the Caspio page.

---

## How It Works

The extension operates in four stages:

```
┌─────────────────────────────────────────────────────────────────┐
│  STAGE 1: Queue Building                                        │
│  When you click a vendor link on the Caspio page, the extension │
│  scans ALL rows in the table (link, record ID, company,         │
│  duplicate history) and builds a review queue.                  │
├─────────────────────────────────────────────────────────────────┤
│  STAGE 2: Vendor Review                                         │
│  On each vendor page, a toolbar appears at the top with         │
│  approval buttons and the record's duplicate history. After     │
│  you click a button, the tab navigates directly to the next     │
│  vendor — no need to return to Caspio.                          │
├─────────────────────────────────────────────────────────────────┤
│  STAGE 3: Background Saving                                     │
│  Meanwhile, the Caspio tab (in the background) sends each       │
│  decision directly to the Caspio server, using the same request │
│  the page itself uses — up to 3 records at a time, no page      │
│  reloads, no per-row Edit/Update clicks.                        │
├─────────────────────────────────────────────────────────────────┤
│  STAGE 4: Verification & Review Log                             │
│  Each save is checked against the value Caspio stored. Failures │
│  are retried automatically. Every decision and its result is    │
│  written to the review log, downloaded as CSV at the end.       │
└─────────────────────────────────────────────────────────────────┘
```

The key advantage is that **Stage 2 and Stages 3–4 run in parallel** — you keep reviewing vendors while Caspio saves your previous decisions in the background.

### Submission details

- **Speed.** Caspio's server needs about **1.7 s per record** (≈0.4 s to read the row + ≈1.3 s to save it, measured from a HAR capture). Saving up to **3 records in parallel** brings the effective cost to roughly **0.6 s per record**, which keeps pace with quick reviewers.
- **Non-destructive.** Before saving, the extension reads the row's current values and re-sends every editable field unchanged except the approval field. The set of editable fields is preconfigured per DataPage or auto-discovered from the inline-edit form on first use.
- **Verified.** Caspio's response contains the row as stored. A decision only counts as **Saved** when the stored approval value matches your choice.
- **Retried.** If a save fails, the extension switches to one-at-a-time mode and tries again; if Caspio's answer still does not check out, it falls back to clicking Edit → select → Update on the Caspio page. Parallel saving resumes after 5 saves in a row have succeeded.
- **Paused, not failed.** Problems that are not about one particular record — no connection, a timeout, a server error, an expired login or security check — do **not** mark decisions as Failed. Saving pauses, the decisions stay pending, and the extension retries on its own (after 2 s, 5 s, 15 s, 30 s, then every 60 s, and immediately when the browser reports that the network is back). Saving continues as soon as one attempt succeeds. A decision is only marked **Failed** when the problem is specific to that record (it is not on the Caspio page, or Caspio keeps refusing that one record while others save fine); you can resubmit it with **Retry failed**.
- **One owner per decision.** Each decision is saved only by the Caspio tab it was started from. Other Caspio tabs — the same DataPage, another DataPage, or any other Caspio page — never submit it.
- **Resilient.** Each request times out after 30 s so a stuck request cannot block the queue, the Caspio tab is protected from Chrome's automatic tab discarding while a session is active, and after a page reload saving waits until the results table is actually on the page.

---

## Usage Guide

### Starting a Review Session

1. Open your Caspio data page in Chrome (e.g., `https://c1abz485.caspio.com/dp/...`).
2. Click on **any external vendor link** in the table (e.g., an Amazon seller link).
3. A new tab opens with the vendor's page. The extension automatically:
   - Scans all rows in the Caspio table
   - Builds a review queue starting from the row you clicked
   - Displays the **approval toolbar** at the top of the vendor page

<!-- Screenshot: Caspio page with vendor links visible, one highlighted -->
`[Screenshot: caspio-page-with-links.png]`

### Making Approval Decisions

Once the approval toolbar appears at the top of the vendor page:

<img src="screenshots/toolbar-no-duplicates.png" alt="Vendor toolbar without duplicate history" width="1280">

1. Review the vendor's information on the page, including the duplicate history (see [Duplicate History](#duplicate-history)).
2. Click one of the approval buttons. The available buttons depend on which DataPage you started from (see [Approval Options](#approval-options)):
   - **Catman Approval** page: **Approved without KAM** (green) · **Approved with KAM** (blue) · **Declined** (red)
   - **Initial Application Sorting** page: **OK (approved)** (green) · **Declined** (red)
3. The page automatically navigates to the **next vendor** in the queue.
4. The toolbar shows your progress (e.g., `Review 43 / 50`) and how many decisions are still being saved to Caspio (`Caspio: 3 pending` or `Caspio: all saved`). If the pending number keeps growing, Caspio is temporarily behind — it catches up on its own; just keep the Caspio tab open. If it turns red (`· paused` or `Caspio tab closed`), saving has stopped for the moment — your decisions are kept; see [Toolbar Reference](#toolbar-reference-vendor-page).

The toolbar is available as soon as the vendor page starts loading — you do not have to wait for the page to finish.

> **What happens in the background:** After each decision, the Caspio tab saves your choice directly to the Caspio server and verifies the stored value — no page reload and no action from you. See [Submission details](#submission-details).

### Duplicate History

If the Caspio DataPage has a **Duplicates: what happened before** column (or its Russian name **Дубли: что было раньше**), its value is shown on every vendor page:

<img src="screenshots/toolbar-duplicates.png" alt="Vendor toolbar with duplicate history banner" width="1280">

- **Duplicates found** — an amber banner below the toolbar. Each duplicate type (`PHONE_DUP`, `COMPANY_DUP`, `STORE_DUP`, `WECHAT_DUP`, `BL_DUP`, …) is shown on its own line, with the number of earlier **approved** (green) and **declined** (red) applications and the date of the last one.
- **No duplicates** (the cell is empty / NULL) — a small green **No duplicates** tag next to the progress indicator.
- **DataPage without the column** — nothing is shown.

### Skipping a Vendor

If you want to skip a vendor without making a decision:

1. Click the **Skip** button on the toolbar.
2. The page navigates to the next vendor immediately.
3. Nothing is saved to Caspio for the skipped vendor; it is recorded in the review log with status **Skipped**.

> **Note:** To review skipped vendors later, filter the review log by `Status = Skipped` and process those records on the Caspio page.

### When a Vendor Page Does Not Load or Is Not the Current One

A decision always applies to the vendor named by the toolbar's progress indicator. The extension makes sure the page you are looking at is that vendor's page:

- **You pressed Back (or Forward) to another vendor's page.** The toolbar shows **This page is not the current vendor** and offers only **Go to current vendor** and **Stop** — no approval buttons, so you cannot decide on a vendor you are not looking at. Moving around *inside* one vendor's site, and going back there, is fine: the approval buttons stay.
- **The vendor page cannot be opened** (address not found, connection refused, certificate error…). Instead of Chrome's error page you get a page from the extension that shows the address and the reason, with the normal toolbar on top — decide, **Skip**, or **Try again**.
- **The next page does not appear** (the site does not answer, or the link starts a download). After 10 seconds the toolbar offers **Retry** and **Skip** for the vendor that is not loading.
- **You started a new session while an old review tab was still open.** The toolbar in the old tab changes to **A newer review session has replaced this one** and can only be closed.
- **A decision could not be recorded** (for example the extension was just reloaded). The toolbar says so and offers **Try again** — it never silently pretends to move on.

### Stopping a Review Session

To end the review session before all vendors have been reviewed:

1. Click the **Stop** button on the toolbar.
2. The toolbar disappears and the current page remains open.
3. Any decisions you already made **continue to be saved** in the background on the Caspio tab.
4. When they have all been processed, the review log of the session is downloaded automatically.

> **Important:** Stopping only ends the review flow — it does not cancel decisions you have already made. Those will still be saved to Caspio.

### Completing All Reviews

When you reach the last vendor in the queue and make your decision:

1. The vendor tab closes automatically.
2. Chrome switches back to the Caspio tab.
3. The Caspio tab finishes saving any remaining decisions; the status bar at the top of the page shows the progress (see below).
4. When every decision of the session has been processed, the **review log is downloaded automatically** (see [Review Log (CSV)](#review-log-csv)).

### Checking Results on the Caspio Page

While decisions are being saved, and after a session, a large status bar is shown at the **top center of the Caspio page**:

| State | Example |
|---|---|
| Saving (amber) — keep this tab open | <img src="screenshots/status-bar-pending.png" alt="Saving to Caspio: 13 pending" width="520"> |
| Some failed (red) | <img src="screenshots/status-bar-failed.png" alt="2 of 25 decisions could not be saved" width="714"> |
| All saved (green) | <img src="screenshots/status-bar-done.png" alt="All 25 decisions saved" width="486"> |

Each processed record in the Caspio table is also marked:

- Row tinted green with a **✓ Saved: Declined** tag — the value was verified on the server. If the approval column is visible in the row, it is updated to the stored value.
- Row tinted red with a **✗ Not saved: Declined** tag — the decision could not be saved.

> The marks are visual only. Refresh the Caspio page to see the table exactly as stored on the server.

If you try to close or reload the Caspio tab while decisions are still pending, Chrome asks **"Leave site?"** — choose **Cancel** and wait until the bar turns green or red.

### Retrying Failed Decisions

1. On the red status bar, click **Retry failed**.
2. The failed decisions are put back into the queue and saved again; the bar turns amber while they are processed.
3. The log entries are updated in place (the **Attempts** column increases).

If a decision keeps failing, check the **Error** column of the review log (see [Troubleshooting](#some-decisions-are-marked-failed--not-saved)).

### Review Log (CSV)

Every decision (approval or skip) and its save result is recorded. The log is saved straight to your Chrome **Downloads** folder as `Caspio_review_log_YYYY-MM-DD_HHMMSS.csv`:

| How | What is exported |
|---|---|
| **Automatically** when a session ends (last vendor reached, or **Stop** clicked) and all its decisions have been processed | That session |
| **Download log** button on the Caspio status bar | The current / latest session |
| Clicking the **extension icon** in the Chrome toolbar (file name `Caspio_review_log_all_….csv`) — useful if the Caspio tab was closed | All sessions from the last 14 days |

**Columns**

| Column | Meaning |
|---|---|
| Session Started / Session ID | When the review session started and its identifier |
| Position | Position in the queue, e.g. `43 / 50` |
| Decided At | When you clicked the button |
| Record ID / Company / Target URL | The Caspio record and the vendor page reviewed |
| Duplicates | The duplicate history shown during review |
| Decision | The value you chose (empty for skips) |
| Status | `Saved`, `Failed`, `Skipped`, or `Pending` (not processed yet) |
| Method | `AJAX` (fast path) or `UI` (Edit → select → Update fallback) |
| Attempts | Number of save attempts, including retries |
| Saved At / Value in Caspio | When it was verified and the value stored in Caspio |
| Error | Why a save failed (empty when saved) |

The file is UTF-8 with BOM, so Excel shows Chinese company names correctly. Log entries are kept in the browser for 14 days.

---

## Approval Options

The approval buttons shown on the toolbar depend on which Caspio DataPage you started the review from. The extension currently supports two DataPages.

### DataPage 1 — Catman Approval

Started from `/dp/111d6000ed43124f32b24bd99611`. Shows three options:

| Option | Button Color | Value Set in Caspio |
|---|---|---|
| Approved without KAM | Green | `Approved without KAM` |
| Approved with KAM | Blue | `Approved with KAM` |
| Declined | Red | `Declined` |

These values correspond exactly to the options in the **CatmanApproval** dropdown field in Caspio's inline edit form.

### DataPage 2 — Initial Application Sorting

Started from `/dp/111d6000f90d0b783d8f420784b1`. This page only displays applications whose **Target Market** field is empty, so every record needs a decision. Shows two options:

| Option | Button Color | Value Set in Caspio |
|---|---|---|
| OK (approved) | Green | `OK (approved)` |
| Declined | Red | `Declined` |

These values correspond exactly to the options in the **Target Market** dropdown field in Caspio's inline edit form.

---

## Toolbar Reference (Vendor Page)

The approval toolbar appears at the top of each vendor page during an active review session. The approval buttons vary by DataPage (see [Approval Options](#approval-options)); **Skip** and **Stop** are always present.

<img src="screenshots/toolbar-failed.png" alt="Vendor toolbar with a failure indicator" width="1280">

**Buttons**

| Button | Color | Action |
|---|---|---|
| **Approved without KAM** | Green | *(Catman Approval page)* Save "Approved without KAM" and go to next vendor |
| **Approved with KAM** | Blue | *(Catman Approval page)* Save "Approved with KAM" and go to next vendor |
| **OK (approved)** | Green | *(Initial Application Sorting page)* Save "OK (approved)" and go to next vendor |
| **Declined** | Red | Save "Declined" and go to next vendor |
| **Skip** | Gray | Skip this vendor (logged as Skipped) and go to next vendor |
| **Stop** | Gray | End the review session; decisions already made continue saving |

**Indicators**

| Indicator | Meaning |
|---|---|
| `Review 43 / 50:` | Position in the review queue |
| `No duplicates` (green tag) | The record's Duplicates column is empty |
| Amber **Duplicates** banner | The record has duplicate history (see [Duplicate History](#duplicate-history)) |
| `Caspio: all saved` (gray) | Every decision so far has been processed |
| `Caspio: N pending` (amber) | N decisions are still being saved in the background |
| `· M failed` (red) | M decisions of this session could not be saved — use **Retry failed** on the Caspio page |
| `Caspio: N pending · paused` (red) | Saving is paused on the Caspio tab (connection problem, Caspio error or security check). Decisions are kept and retried automatically; open the Caspio tab if it does not clear up |
| `Caspio tab closed · N pending` (red) | The Caspio tab was closed. Open the Caspio page again and the pending decisions are saved automatically |

**Other toolbar states**

| Toolbar shows | Meaning |
|---|---|
| **This page is not the current vendor** + **Go to current vendor** | You went back or forward to another vendor's page; approval buttons are hidden |
| **The next page is taking a long time to load** + **Retry** / **Skip** | The next vendor page has not appeared for 10 seconds |
| **This decision could not be recorded…** + **Try again** | The extension could not store the decision; nothing was saved |
| **A newer review session has replaced this one** / **This review session has ended** + **Close** | This toolbar belongs to a session that is over |

---

## Status Bar Reference (Caspio Page)

| Element | Meaning |
|---|---|
| **⏳ Saving to Caspio: N pending** (amber) | Decisions are being saved; keep the tab open. `· M failed` is appended when some have failed. |
| **⚠ Saving paused — connection problem · N pending** (red) | Caspio cannot be reached. Decisions are kept; saving is retried automatically and resumes by itself |
| **⚠ Saving paused — Caspio is not accepting updates · N pending** (red) | Caspio answers, but not with a valid save (for example the login expired). Decisions are kept and retried automatically; reload the page if it does not clear up |
| **⚠ Caspio security check required · N pending** (red) | Caspio's firewall wants the browser to verify itself again; click **Reload page** |
| **⏳ N pending — waiting for the results list on this page** (amber) | The records are not listed on the page yet (still loading, or the search form is shown). Saving continues automatically once the table appears |
| **⚠ M of N decisions could not be saved to Caspio** (red) | Saving finished with failures |
| **✓ All N decisions saved to Caspio** (green) | Saving finished, everything verified (shown for 30 minutes after the session ends) |
| **Reload page** | Reload the Caspio page; pending decisions are kept and saved after the reload |
| **Try again** | Retry saving now instead of waiting for the next automatic attempt |
| **Retry failed** | Resubmit the failed decisions of the latest session |
| **Download log** | Download the review log CSV of the latest session |
| **×** | Hide the bar for this session |

---

## Troubleshooting

### The toolbar does not appear on the vendor page

- **Cause:** The extension may not be loaded or enabled, or the Caspio page was opened before the extension was (re)loaded.
- **Fix:** Go to `chrome://extensions` and verify the extension is enabled. If it shows errors, click **Reload**. Then refresh the Caspio page and click a vendor link again.

<!-- Screenshot: Reload button on the extension card -->
`[Screenshot: extension-reload.png]`

### The toolbar appears but nothing happens when I click a button

- **Cause:** The extension was reloaded or updated while the vendor page was open, so the toolbar on that page lost its connection.
- **Fix:** Go back to the Caspio page, refresh it (F5) and click a vendor link to start a new session. From v2.0.0 the toolbar reports a decision it could not record (**This decision could not be recorded…**) instead of showing “Loading next page...” forever.

### The pending count does not go down

- **Cause:** Saving is paused or the Caspio tab is gone. The toolbar chip tells you which: `· paused` (connection problem, Caspio error or security check) or `Caspio tab closed`.
- **Fix:** Switch to the Caspio tab and read the status bar at the top — it names the reason and offers **Try again** / **Reload page**. If the tab was closed, open the same DataPage again. Pending decisions resume automatically; nothing is lost. Records that are no longer shown on the page cannot be saved and will be marked **Failed** — see below.

### Some decisions are marked Failed / Not saved

Open the review log and check the **Error** column. It lists every attempt in order, e.g. `AJAX #1: … | AJAX #2: … | UI: …` — the **first** entry is usually the root cause:

| Error | Cause | Fix |
|---|---|---|
| `blocked by Caspio security check (AWS WAF: …)` | Caspio's firewall token expired (logs from v1.5.1 and earlier show this as `unexpected response from Caspio (not JSON)` followed by `UI: Caspio inline edit form did not open`). | Reload the Caspio page (F5), then click **Retry failed**. From v1.6.0 this is handled automatically. |
| `"…" is not an approval option of this Caspio page` | The decision was made for a different DataPage than the one trying to save it (only possible with decisions left over from v1.x). | Open the DataPage the decision belongs to; it is picked up and saved there. |
| `Record not found on the current Caspio page …` | The record is no longer in the Caspio table (page reloaded with a different filter, other page of results, or already processed by someone else). | Show the record on the Caspio page again and click **Retry failed**, or update it manually. |
| `Value was not saved: Caspio shows "…" instead of "…"` | Caspio accepted the request but stored a different value. | Click **Retry failed**. If it repeats, the dropdown options may have changed — see below. |
| `no response from Caspio within 30 s` / `HTTP …` / `Failed to fetch` | Network problem or Caspio server issue. | From v2.0.0 these do not mark a decision Failed by themselves: saving pauses and retries automatically. If a decision did end up Failed, check your connection / Caspio login, then click **Retry failed**. |
| `Caspio did not return this record … (row position N; Caspio returned record(s) X)` | Caspio located a different row than expected — the table changed on the server since the page was loaded. | Refresh the Caspio page and click **Retry failed**. |
| `Caspio inline edit form did not open` / `Option "…" could not be selected …` | The UI fallback could not operate the Caspio form (usually after the fast path already failed — check the earlier entries). | Refresh the Caspio page and click **Retry failed**; otherwise update the record manually. |

### The review log was not downloaded

- **Cause:** The Caspio tab was closed before all decisions were processed, or Chrome blocked the download.
- **Fix:** Click the extension icon in the Chrome toolbar to download all logs from the last 14 days. Check `chrome://downloads` if nothing appears. The icon shows a small **0** if there is nothing to export and a **!** if the export failed (hover over it for the reason). A very large log is saved as several files (`…_part1of3_…csv`).

### Chrome shows "Leave site?" when I close or reload the Caspio tab

- **Cause:** Decisions are still waiting to be saved.
- **Fix:** Click **Cancel** and wait until the status bar turns green or red. Leaving anyway does not lose the decisions — they resume the next time you open the same Caspio DataPage — but they are not saved in the meantime.

### Caspio shows "Invalid entry in one or more fields"

- **Cause:** The dropdown values may have changed in Caspio.
- **Fix:** Manually click Edit on any row in Caspio, open the approval dropdown (CatmanApproval or Target Market), and check that the option values match those listed in [Approval Options](#approval-options). If they have changed, the extension configuration needs to be updated.

### An approval was saved, but another column looks blank or changed

- **Cause:** The fast path re-submits every editable field. If a DataPage's editable columns changed in Caspio and the extension's field list is out of date, a newly added column may be submitted blank.
- **Fix:** Update `ajax.editableFields` for that DataPage in `caspio/config.js`, or clear the extension's cached field list (remove the extension's storage / reload it) so it re-discovers the current fields. After a Caspio schema change, verify one record's other columns are preserved before running a large batch.

### The extension does not pick up all rows

- **Cause:** Only rows visible on the current Caspio page are scanned.
- **Fix:** Make sure your Caspio page is configured to display all rows (the `cbCurrentPageSize` parameter should be set high enough, e.g., `999`).

### The extension stopped working after a Chrome update

- **Fix:** Go to `chrome://extensions`, find **Caspio Approval Assistant**, and click **Reload**. If that does not work, remove the extension and load it again using the installation steps above.

---

## FAQ

**Q: Does the extension modify any data on external vendor pages (e.g., Amazon)?**
A: No. The extension only adds a visual toolbar overlay to the top of the page. It does not interact with or modify the vendor page content in any way.

**Q: Can I use other tabs while a review session is running?**
A: Yes. The review session only uses two tabs — the Caspio tab (background) and the vendor review tab. You can freely use other tabs; the extension does nothing on pages that are not the review tab.

**Q: Can I have Caspio open in more than one tab?**
A: Yes. Each decision is saved only by the Caspio tab you started the session from. A second tab with the same DataPage, another DataPage or any other Caspio page leaves the queue alone.

**Q: Could a vendor's website press the approval buttons by itself?**
A: No. The toolbar lives in an isolated part of the page that the website's own scripts cannot reach, and it only reacts to real clicks from your mouse.

**Q: What happens if I close the Caspio tab during a review session?**
A: Decisions you make are kept, but they cannot be saved while the Caspio tab is closed; the toolbar shows **Caspio tab closed · N pending** in red. They are saved automatically the next time you open the same Caspio DataPage (as long as the records are shown on it). Keep the Caspio tab open during the session for the best result.

**Q: What happens if I close the vendor tab during a review session?**
A: The review session ends. Decisions already made continue to be saved on the Caspio tab, and the session's log is downloaded as soon as they are all processed. To continue, go back to the Caspio page and click another vendor link.

**Q: Can I run multiple review sessions at the same time?**
A: No. Only one review session can be active at a time. Starting a new session (by clicking a vendor link on Caspio) replaces the current queue — but decisions from the previous session that were not saved yet are still saved. If the previous session's review tab is still open, its toolbar is switched off so it cannot record a decision against the new session.

**Q: How do I know every decision was really saved?**
A: Each save is verified against the value Caspio stored. Check the status bar on the Caspio page (green = all saved), the ✓ / ✗ marks on the rows, or the **Status** column of the review log.

**Q: Where is the review log stored?**
A: Log entries are stored locally in Chrome (`chrome.storage.local`) for 14 days and downloaded to your Downloads folder as CSV. Nothing is uploaded anywhere.

**Q: Does this extension send any data to third-party servers?**
A: No third parties are involved. Coordination between your tabs uses Chrome's built-in APIs (`chrome.storage.local` and `chrome.runtime.sendMessage`). To save approvals, the extension makes network requests only to **your own Caspio server** (`*.caspio.com`) — the same `GetRowData` / `UpdateRow` requests the Caspio page itself sends when you edit a row manually. Your existing Caspio login session is used; no credentials are stored or sent anywhere else. Vendor pages (e.g., Amazon) are never contacted by the extension.

**Q: Is the fast submission safe — can it corrupt my records?**
A: It is designed to be non-destructive. Before saving, it reads the row's current values and re-sends every editable field unchanged except the one approval field you chose. Fields it cannot confirm from the current row data are left out rather than blanked, and approval writes are idempotent (re-writing the same value is harmless). The one scenario to watch is a DataPage whose editable columns changed after the field list was configured — see Troubleshooting.

**Q: Does the extension work with other Caspio applications?**
A: It is configured for two DataPages — **Catman Approval** and **Initial Application Sorting**. Other Caspio pages fall back to the Catman Approval behavior. To support another DataPage, see [For Developers](#for-developers).

---

## For Developers

### Files

| File | Runs in | Purpose |
|---|---|---|
| `manifest.json` | — | Extension manifest (MV3), permissions, version |
| `background.js` | Service worker | Sessions, checking that each decision belongs to the current item, tab navigation, ownership of pending decisions, review log creation, CSV export |
| `shared/common.js` | Everywhere | Storage key names, pure helpers (sequence numbers, URL checks, CSV), safe wrappers for messaging and storage |
| `caspio/config.js` | Caspio pages | `DATAPAGE_CONFIGS` and the shared namespace |
| `caspio/queue-policy.js` | Caspio pages | Pure scheduling rules: which decision to submit next, when to pause, when a failure is final |
| `caspio/store.js` | Caspio pages | In-memory mirror of storage (kept current from change events), log updates |
| `caspio/dom.js` | Caspio pages | Reading the results table, locating rows, row marks, DOM wait helpers |
| `caspio/ajax-engine.js` | Caspio pages | Fast path: `GetRowData` + `UpdateRow` with verification |
| `caspio/ui-engine.js` | Caspio pages | Fallback: Edit → select → Update on the page |
| `caspio/waf.js` | Caspio pages | Passing Caspio's security check silently |
| `caspio/status-bar.js` | Caspio pages | Status bar, **Retry failed**, automatic log export |
| `caspio/scheduler.js` | Caspio pages | Runs the queue using the engines and the policy |
| `caspio/main.js` | Caspio pages | Start-up: queue building on link click, registration, event wiring |
| `target-content.js` | Vendor pages, `fallback.html` | Approval toolbar (in a closed Shadow DOM), duplicate banner, Caspio status chip |
| `fallback.html` / `.css` / `.js` | Extension page | Shown instead of Chrome's error page when a vendor page cannot be loaded |
| `tests/unit/` | Node | Unit tests for `shared/common.js` and `caspio/queue-policy.js` |
| `tests/e2e/` | Node + Chromium | End-to-end tests against a mock Caspio server and mock vendor sites |
| `manual.html` | — | User manual (same content as this README, formatted) |

### Storage keys (`chrome.storage.local`)

| Key | Content |
|---|---|
| `caspioSession` | Active session cursor (small, rewritten on every decision): `sessionId`, position, tab IDs, DataPage ID and config, and which item the review tab's current page belongs to |
| `caspioSessionItems` | The session's queue items (`targetUrl`, `recordId`, `duplicates`, `company`); written once per session |
| `caspioOp:<seq>` | One pending decision `{recordId, choice, sessionId, logKey, dataPageId, caspioTabId}`; removed when processed. One key per decision so concurrent writers never overwrite each other; `dataPageId` / `caspioTabId` name the Caspio tab that saves it. |
| `caspioQueueState:<dataPageId>` | Summary written by the Caspio tab (running / paused and why, saved and failed counts) for the vendor toolbar |
| `caspioLog:<seq>` | One review-log entry per decision or skip (kept 14 days) |
| `caspioSessionEnd:<sessionId>` | `{endedAt, exported}` — used to trigger the automatic CSV export once |
| `caspioLastSessionId` | Latest session, used by the status bar |
| `discoveredFieldsMap` | Editable fields auto-discovered per DataPage |

`chrome.storage.session` (memory only) holds `nav:<history entry key>` → item index, used to tell which vendor a page reached with Back / Forward belongs to. The v1.x key `taskQueue` is removed on update.

### Adding a DataPage

Add an entry to `DATAPAGE_CONFIGS` in `caspio/config.js`, keyed by the DataPage ID from the URL (`/dp/<id>`):

| Field | Meaning |
|---|---|
| `inlineEditField` | `name` of the approval `<select>` in Caspio's inline edit form (UI fallback) |
| `approvalLabel` | Text contained in the approval column's header (used to show the saved value in the row) |
| `options` | Buttons shown on the vendor toolbar (`text`, `value`, `className`). Also the list of values the page is allowed to save. |
| `ajax.approvalField` | Approval field name in Caspio row data (without the `InlineEdit` prefix) |
| `ajax.editableFields` | **All** editable fields of the inline edit form — fields not sent are cleared by Caspio |
| `ajax.pageId` | DataPage `PageID` (usually `"2"`) |

Bump `version` in `manifest.json` (and the version shown in `manual.html` / this README) for every change.

### Tests

```
npm test            # unit tests (Node only)
npm run test:e2e    # end-to-end tests
```

The end-to-end tests load this folder as an unpacked extension into a real Chromium and run complete review sessions against `tests/e2e/mock-server.js`, which plays both Caspio (results table, `GetRowData` / `UpdateRow`, firewall challenge, inline edit form) and the vendor sites. They need `playwright-core` and a Chromium build (see the notes at the top of `tests/e2e/harness.js`) and are skipped when those are missing. The mock follows the conventions the extension relies on; it is not Caspio itself, so changes to the Caspio-facing code should still be checked once on a real DataPage.

---

## Changelog

### v2.0.0
Reliability and speed overhaul. Nothing changes in how you start or run a review.

- **A decision can no longer land on the wrong record.** Every decision now carries the session, position and record it was made for, and is refused unless the review tab is showing that vendor's page. Previously a toolbar left open from an earlier session, or pressing **Back** to the previous vendor, could record the decision against a different record.
- **Other Caspio tabs no longer disturb the queue.** A decision is saved only by the Caspio tab it was started from. Before, any other Caspio tab picked up pending decisions, could not find the rows and marked them Failed.
- **Pause instead of a wave of failures.** Connection problems, timeouts, server errors and an expired login pause saving and keep the decisions pending; saving resumes automatically. Previously each decision was tried three times and marked Failed, one after another, for as long as the problem lasted. The vendor toolbar now shows when saving is paused or the Caspio tab was closed.
- **Parallel saving comes back.** One failed request used to switch to one-at-a-time saving until the page was reloaded; it now returns to 3 in parallel after 5 successful saves.
- **Reload-safe.** After the Caspio page is reloaded, saving waits for the results table instead of failing pending decisions because the rows were not on the page yet.
- **Vendor pages that do not load.** A dead link shows an extension page with the toolbar instead of Chrome's error page; a page that never appears offers **Retry** / **Skip** after 10 seconds.
- **Faster, sturdier toolbar.** It appears as soon as the vendor page starts loading, is isolated from the site's styles and scripts (a site cannot hide it, restyle it or click it), and survives sites that rebuild the page.
- **Next page opens without waiting for the Caspio tab**, and the extension no longer does any work on pages outside a review session.
- **Session housekeeping.** Closing the review tab ends the session and exports its log; leftovers are cleaned up after a browser restart or extension update.
- **Review log.** Very large exports are split into several files instead of failing; the extension icon shows when there is nothing to export or the export failed. Mail and phone links in a row are no longer mistaken for the vendor link.
- Internals: `caspio-content.js` split into `caspio/*.js`, shared code in `shared/common.js`, storage reads reduced from 6–9 full reads per decision to none, unit and end-to-end tests added. New permissions: `webNavigation`, `unlimitedStorage`; `activeTab` is no longer requested.

### v1.6.0
- **Caspio security check handled.** Caspio sits behind an AWS WAF firewall. When its browser token expires, every save request is answered with an empty `HTTP 202` (`x-amzn-waf-action: challenge`). Earlier versions treated this as a normal error, so every decision after that point failed — including **Retry failed**, because the page was never reloaded. The extension now recognizes the firewall response, passes the check silently in a hidden frame and continues saving.
- If the check cannot be passed silently, saving **pauses** instead of failing: decisions stay pending and the status bar shows **⚠ Caspio security check required** with **Reload page** and **Try again**. After the reload, pending decisions are saved automatically.
- No more slow UI fallback while blocked by the firewall (it could not work and cost about 10 s per decision).

### v1.5.1
- **Multi-line duplicate history.** A Duplicates cell can list several duplicate types (`PHONE_DUP`, `COMPANY_DUP`, `STORE_DUP`, `WECHAT_DUP`, `BL_DUP`, …), one per line. Line breaks are now preserved and each type is shown on its own line in the banner (previously the lines ran together).
- The Russian column name **Дубли: что было раньше** is recognized as well as the English one.
- **Better failure diagnostics.** The log's **Error** column now lists every attempt (`AJAX #1: … | AJAX #2: … | UI: …`) instead of only the last one, and says which record Caspio returned or which message it sent. Decisions that succeeded after a retry keep the earlier errors as `Recovered after: …`.
- Documentation overhaul: updated guide, toolbar and status bar references, troubleshooting by error message, developer notes, and screenshots.

### v1.5.0
- **Verified saves.** Caspio's `UpdateRow` response contains the stored row; a decision now only counts as saved when the stored approval value matches the choice. Previously any parseable response counted as success, so a save the server did not apply was silently lost.
- **Automatic retry.** A failed save is retried once more via the fast path (one at a time), then via the Caspio UI. Remaining failures are shown in red and can be resubmitted with **Retry failed**.
- **Request timeout.** Each Caspio request times out after 30 s, so a stuck request can no longer block the queue.
- **Caspio tab kept alive.** The Caspio tab is excluded from Chrome's automatic tab discarding during a review session.
- **Status bar at the top center of the Caspio page** with larger, bolder text: pending / failed / all-saved states, plus **Retry failed** and **Download log** buttons. Saved and failed records are also marked directly in the Caspio table.
- **Review log (CSV).** Every decision and its result is logged and downloaded automatically when a session finishes; it can also be downloaded from the status bar or by clicking the extension icon. Requires the new `downloads` permission.
- The vendor-page toolbar chip now also shows failures (`Caspio: N pending · M failed`).

### v1.4.0
- **No more lost decisions.** Pending decisions are now stored one storage key per decision instead of a single shared array. Previously, the background worker (adding decisions) and the Caspio tab (removing finished ones) could overwrite each other's changes when you clicked quickly, silently dropping a decision. Pending decisions left over from earlier versions are migrated automatically. Starting a new review session no longer discards decisions that have not been saved yet.
- **Parallel submission.** Up to 3 different records are saved to Caspio at the same time (same record: always in order). HAR analysis showed Caspio reuses one session token across requests, so parallel requests are safe; on any failure the extension automatically drops back to one-at-a-time.
- **No background-tab slowdown.** Chrome limits timers in background tabs to about once per second. The submission loop no longer relies on timers, and the UI fallback waits on DOM changes instead of polling.
- **Backlog visibility.** The vendor-page toolbar shows **Caspio: N pending** / **Caspio: all saved**; the Caspio tab shows the pending count and warns before you close it while decisions are still pending.
- Corrected the documented submission time: Caspio's server needs about 1.7 s per record (not 0.2–0.5 s as previously stated).

### v1.3.0
- **Duplicate history on the vendor page.** When the Caspio DataPage has a **Duplicates: what happened before** column, its value is captured for every row when the review queue is built and shown at the top of each vendor page as an amber banner, with the duplicate type and the approved / declined counts highlighted. An empty (NULL) value shows a small **No duplicates** tag; DataPages without the column show nothing.
- The page offset under the toolbar now follows the toolbar's actual height, so the taller toolbar never covers the vendor page's content.

### v1.2.0
- **Fast background submission.** Approvals are submitted by replaying Caspio's own `UpdateRow` AJAX request directly, removing the full page reload that occurred for every record. *(The speed figure originally stated here was corrected in v1.4.0.)*
- **Non-destructive updates.** Each row's current values are read first (`GetRowData`) and re-submitted unchanged except for the approval field.
- **Editable-field auto-discovery + caching.** Fields are read from the inline-edit form on first use and persisted, so the fast path applies from the first record in later sessions.
- **Automatic fallback.** If any required token or field is unavailable, the extension falls back to the original UI-driven Edit → select → Update method.
- **Continuous draining.** The Caspio tab drains the whole pending queue in one pass instead of one operation per page reload.

### v1.1.0
- Added multi-DataPage support (per-DataPage approval options and fields via `DATAPAGE_CONFIGS`).

### v1.0.0
- Initial release: continuous vendor-review flow with an on-page approval toolbar and background Edit → select → Update automation.
