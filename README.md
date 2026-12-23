# MyFinanceHub

A self-hosted personal finance tracker for households. Import transactions via CSV, log income and expenses, track subscriptions, set bill reminders, attach receipts, auto-categorize with a rules engine, and explore spending through a rich analytics dashboard. Now with **real-time Web Push notifications** orchestrated by **Temporal** workflows — bill reminders, budget alerts, price-hike detection, daily recap, a weekly digest, monthly close summaries, and auto-detected **trip tracking** all land on your phone's lock screen exactly when they should. Reliability is baked in via **nightly verified SQLite backups** and a **weekly integrity check** that pages you on corruption. All runs locally, no cloud dependency. Installable as a PWA on mobile and desktop.

## Features

### Household — more than one person
Every transaction, subscription, bill and savings contribution belongs to a **person** or to **Shared** (the household as a whole), so a two-income home sees who earned and who spent everywhere:
- **One "whose money" filter for the whole app** — *Everyone · each person · Shared* chips on every page; pick one and the dashboard, transactions, charts, budget, bills, subscriptions and year review all follow (remembered between visits).
- **Splits everywhere** — income and spending by person on the dashboard (plus income bars stacked by person), *Income by person* / *Spending by person* / *Categories by person* charts, who-spent-it bars under each budget, who-saved-what on each goal, per-person cards in Year in Review, and *Who earned / Who spent* in the monthly email and the month-end push.
- **👥 Household page** (`#/people`) — each person's month and year, their paychecks and linked login; admins add, rename, recolour, link a login, or remove a person (moving their entries to Shared or merging them into someone else).
- **Assigning** — new entries default to whoever is signed in; every form has a *Whose* picker; **rules** can *Assign to person* (e.g. payee contains "Clinic" → Sam); CSV import takes a *whose statement* choice or a `Person` column; scanned receipts go to the uploader; export includes `Person`.
- **Logins** — an admin/member signing in through Authentik gets a person automatically (or is linked to one with the same name). Viewers don't.
- **Ask** understands people ("Income by person per month this year").
- **Upgrading** — on first boot every existing entry is given to the first admin (the only earner until then). Re-assign anything that was someone else's from its Edit → Whose.

### Dashboard
Analytics-first home page with a Monarch Money-style layout — pill navigation on desktop, bottom nav on mobile.

- **Cumulative spending area chart** — MTD spend vs last month's pace, with month-end projection
- **Smart Insights widget** — 4 dynamic, data-driven observations (MoM pace change, biggest category swing, day-of-week pattern, top merchant) computed from existing data — none hard-coded
- **Subscription price-hike alerts** — red-bordered card at the top whenever a recurring charge crept up vs its expected amount
- **Category breakdown** — sticky right panel with donut chart, per-category sparklines (6-month trend), and share percentages
- **Income & savings rate** — dual bar showing spent vs saved, color-coded by savings health
- **Savings goals card** — active goals shown as saved / target with a progress bar and pace info (amount/month needed to hit the target date); clickable to manage
- **Largest transactions**, **upcoming bills**, **budget overview**, **cash flow + Sankey** ("Where Money Flows") — clickable, drill into the underlying transactions modal
- **Greeting** with display name (configurable per user)

### Charts
- **Spending Heatmap** — GitHub contribution-graph style full-year calendar; each day color-coded by spend intensity (percentile-based palette); click a day → its transactions
- **Category Trend** — multi-line cumulative chart per category across 3 / 6 / 12 months; compare within-month pace and totals at a glance
- **Per-Merchant Trend modal** — click any payee anywhere in the app → modal with the same cumulative-per-month chart scoped to that merchant. Shows MTD vs same-day-last-month with a percent delta.
- **Spending by Payee**, **Category Breakdown**, **Income vs Expenses Trend**, **Top Payees detail** — all clickable, all drill into filtered transactions

### Transactions
- Add / edit / delete with an **Expense vs Income toggle**
- **Paychecks for everyone who works** — **💰 Add income** opens a pre-filled form with a chip for each earner's saved paycheck (payee, amount, category, weekly / every-2-weeks / monthly), so a two-income household logs either paycheck in one tap. Each paycheck's next payday is worked out from the last income logged from its payee; when one is due the button turns green ("Payday — log Sam $X", or "2 paydays due") and the form opens on that paycheck and date. Got a raise? Edit the amount ("Remember as …'s paycheck" ticks itself) and add. **+ Someone else** adds another earner. Picking **+ Income** in the regular form fills the due paycheck (else your own) into empty fields. Each paycheck belongs to a household person, and its payday is tracked per person, so two people at one employer don't collide. Saving paychecks is admin-only; any member can log income.
- **Smart category suggester** — tab out of the payee field and the category auto-fills based on your history with that merchant
- **Receipt OCR auto-fill** — attach an image receipt and Tesseract.js reads it locally (no cloud, no LLM, no network calls during inference). Payee and amount fields pre-fill from common patterns like `TOTAL $X.XX` headers. Editable before save.
- Filter by month / category / payee / keyword
- **Receipt attachments** — upload JPG / PNG / WEBP / PDF (≤10 MB)
- **In-app receipt preview** — click any transaction with a receipt anywhere in the app → image or PDF renders inside the modal (no new tabs)
- Pagination, mobile card layout

### Budget
- Per-category monthly limits with color-coded progress bars (green / amber / red)
- Click any category card → modal with all transactions for that month
- Dashboard rows are also clickable into the same modal

### Savings Goals
- Forward-looking savings targets — name, target amount, optional target date, and notes
- Per-goal progress bars and **pace info** (the monthly contribution needed to hit the target date, or a past-due warning)
- **Log contributions** that increment the saved amount; negative amounts allowed for corrections
- Archive goals (keep history without cluttering the active list) and a 🎉 reached state
- Periodic **Temporal nudge push** — celebrates a reached goal, warns when you've fallen behind pace, or gently reminds you to contribute (skips silently when there's nothing to say)

### Subscriptions
- Track recurring charges with billing cycle (weekly / monthly / yearly)
- **Mark Paid** advances next-due date and **auto-creates a transaction**, *unless* a matching transaction already exists (±5 days, ±2% amount tolerance)
- Auto-detect subscription candidates from transaction history

### Bill Reminders
- Due-date tracking with optional recurring roll
- **Mark Paid** rolls the due date and auto-creates a transaction with the same dedup logic
- Overdue count badge in sidebar / mobile header dot

### Push Notifications (PWA)
Two sources fire pushes — **scheduled** alerts from Temporal workflows, and **event-driven** alerts triggered by user actions.

**Scheduled (Temporal workflows, cron-driven):**

| When | What |
|---|---|
| Daily, 6 AM | ✈️ Trip detection scan — clusters of new payees spawn a per-trip tracker workflow that pushes a summary when activity dies down |
| Daily, 8 AM | 🔔 Bills due tomorrow + any overdue bills |
| Daily, 9 AM | 📈 Subscription price hikes detected |
| Daily, 8 PM | 💰 Budget categories at ≥90% of limit |
| Every 3 days, 7 PM | 🎯 Savings goal nudge — celebrate a reached goal, warn about a behind-pace goal, or gently remind to contribute |
| Daily, 9 PM | 📊 Daily recap — what you spent today |
| Sunday, 6 PM | 💡 Weekly insights digest |
| 1st of month, 8 AM | 📅 Month-end close — spent, income, net, top category for the prior month |
| Every 3 days, 4 AM | 🧹 Prune push subscriptions stale > 30 days |

**Event-driven (real-time, fanned out via web-push):**

| Trigger | Sent to | Body |
|---|---|---|
| Transaction added | All other subscribed devices in the household (originator excluded via `X-Push-Endpoint` header) | `💸 Maruthi added a transaction · Costco · -$87.34 · Groceries`<br>`Groceries: 67% of May ($340 of $500)` |
| Income added | All other subscribed devices | `💰 Maruthi logged income · Paycheck · +$2,400.00`<br>`May net so far: +$1,820.00` |

The push body is **dynamic** — for expenses, the second line is whichever of these has the most signal: % of monthly budget if the category has one, deviation from the 180-day average at that merchant, or today's running expense total. For income, it's MTD net. Falls back to the bare payee + amount line if nothing meaningful is computable.

All notifications skip silently when there's nothing to say — no notification fatigue. Each notification deep-links to the relevant page when tapped. Every push attempt — scheduled or event-driven — flows through a Temporal workflow, so retries, payloads, and timing are all visible in the Temporal UI.

**Requires HTTPS.** Web Push is a secure-context-only API — iOS Safari, Chrome, and Firefox all refuse `pushManager.subscribe()` over plain HTTP except on `localhost`. The recommended path for a homelab is **Tailscale serve** (free, real Let's Encrypt cert, end-to-end encrypted, no router config). See [Enabling HTTPS for Push](#enabling-https-for-push).

### Trip Detection
- Fully automatic — no manual "I'm on a trip" toggle
- Daily 6 AM scan looks for clusters of **new payees** (merchants never seen before in your history) appearing in the last 7 days
- ≥3 new payees spawns a per-trip workflow that sleeps in 2-day chunks until the cluster goes quiet, then pushes a single summary: date range, transaction count, total, top category
- Tiny clusters (<3 transactions or <$50 total) are skipped — no notification for a single weekend errand
- Workflow IDs are derived from trip-start date, so duplicate detection is idempotent — the same trip never gets tracked twice

### Reliability
- **Backups and health checks run in the homelab** ([home-lab-utils](https://github.com/phani05353/home-lab-utils/blob/main/docs/postgres-maintenance.md)): a nightly verified `pg_dump` of every database on the shared Postgres, and a weekly health check that includes a test restore. Failures push a card
- **Push subscription self-cleanup** — dead endpoints are removed live on 404/410; the every-3-days cleanup workflow handles the long-tail rot (uninstalled PWAs, revoked permissions, silent devices) by pruning subscriptions whose `last_seen` is older than 30 days

### Year in Review
- Year picker auto-populated from years with transaction data
- Annual income, expenses, net savings, savings rate
- Monthly grouped bar chart, category donut, month-by-month table, top 5 expenses
- All charts clickable → drill into transactions for that month/category

### Rules Engine
- IFTTT-style auto-categorization rules
- Conditions on `payee`, `notes`, or `amount` using `contains / equals / starts_with / ends_with / gt / lt / gte / lte / eq`
- Rules run on every new transaction and every CSV import row
- Bulk-apply to existing transactions

### CSV Import & Export
- Drag-and-drop CSV upload with auto column detection and duplicate detection
- Full transaction export as CSV

### Auth — Authentik SSO (OIDC)
- Login is delegated to a self-hosted **Authentik** instance (stood up by the
  [home-lab-utils](https://github.com/phani05353/home-lab-utils) repo: `./authentik.sh up`).
  No passwords are stored or managed in this app — user/role management lives in Authentik.
- `openid-client` + `express-session` cookies (7-day, httpOnly, SameSite=Lax; no
  `Secure` flag since the homelab runs over plain HTTP)
- **Three roles, driven by Authentik groups** — `admin` > `member` > `viewer`:
  - **admin** — everything (config + destructive ops).
  - **member** — everyday writes: log/edit transactions, mark bills & subscriptions
    paid, contribute to goals, import CSV, OCR receipts. *Not* config or deletes.
  - **viewer** — read-only (plus the read-only "Ask" query and editing own profile).
  - The role comes from the user's **Authentik group**, delivered in the OIDC
    `groups` claim, and is re-evaluated on every login — so changing a user's group
    in Authentik takes effect next time they sign in. The server enforces this
    (default-deny on writes); the policy matrix lives in `db/rbac.js` and is unit-
    tested (`test/rbac.test.js`). All users share the same household data.
  - **Authentik setup:** Authentik's **default `profile` scope mapping already
    emits `groups`** (`[g.name for g in user.ak_groups]`), so no custom scope
    mapping is needed — just create three groups (default names `finance-admins`,
    `finance-members`, `finance-viewers`) and assign each user to one. Override the
    group names with `OIDC_ADMIN_GROUP` / `OIDC_MEMBER_GROUP` / `OIDC_VIEWER_GROUP`,
    the requested scope with `OIDC_SCOPE`, and the no-match fallback role with
    `OIDC_DEFAULT_ROLE` (default `viewer`).
  - **⚠️ Before enabling:** because the `groups` claim is already present, the role
    is recomputed from groups on the next login — a user in none of the groups
    becomes `viewer`. **Add your admin user to `finance-admins` first**, or you'll
    lose admin access. (The absent-claim legacy bootstrap — first user = admin —
    only applies to IdPs that don't emit `groups` at all.)
- **Display name** per user (from the OIDC `name` claim) — shown in the dashboard greeting
- Existing local accounts are linked on first OIDC login by email/username, so
  history and push subscriptions carry over

### Mobile / PWA
- Installable on iOS / Android / desktop
- Offline app shell (network-only for `/api/`)
- Network-first service worker — deploys are picked up on the next page load, no stale-asset glitches
- Bottom nav on mobile, hamburger sidebar for secondary pages
- `env(safe-area-inset-*)` respect — notch & home-indicator safe on iPhone
- Dark theme throughout
- **Customizable home-screen icon** — edit constants in [scripts/generate-icons.py](scripts/generate-icons.py) (`ACCENT`, `FG`, `SYMBOL`) and re-run to regenerate all three sizes (192/512/180). Bump `CACHE` in [public/sw.js](public/sw.js) so installed PWAs refresh.

---

## Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20 (Debian slim) |
| Web framework | Express |
| Database | PostgreSQL 16 via `pg` (tests: in-process Postgres with PGlite) |
| Auth | Authentik SSO via `openid-client` (OIDC) + `express-session` |
| Charts | Chart.js 4 |
| File uploads | `multer` |
| CSV parsing | `csv-parse` |
| **Workflows** | **Temporal** (`@temporalio/worker` + `@temporalio/client`) |
| **Push** | **`web-push`** with auto-generated VAPID keys |
| **OCR** | **`tesseract.js`** — WASM-bundled Tesseract LSTM, English model, runs locally |
| Frontend | Vanilla HTML / CSS / JS (no framework) |

---

## Getting Started

### Local (Node.js)

**Prerequisites:** Node.js 20+, pnpm (via `corepack enable` — the version is pinned in `package.json`) and a PostgreSQL 16 database. Set `FINANCE_DATABASE_URL` in `.env`, plus `ALLOW_EMPTY_DB=1` for the first start; the tables are created then.

```bash
pnpm install
pnpm start
```

Open [http://localhost:3000](http://localhost:3000). Any unauthenticated request redirects to Authentik to log in (set the `OIDC_*` env vars first — see [.env.example](.env.example) and the [home-lab-utils Authentik setup](https://github.com/phani05353/home-lab-utils#authentik-sso)). Roles come from Authentik groups (`admin` / `member` / `viewer`); until that's configured the **first** user to log in becomes admin (see [Auth](#auth--authentik-sso-oidc)).

If a Temporal server isn't reachable on `localhost:7233`, the app logs a warning and runs **without notifications**. All other features work normally. Set `TEMPORAL_DISABLED=1` to silence the warning.

### Homelab Deploy (recommended)

The `deploy.sh` script brings up **two containers** on a private docker network — no docker-compose required.

**Layout:**
```
finance-hub/
├── deploy.sh             ← this script
├── myfinancehub/         ← git repo (auto-cloned on first run)
├── container-data/       ← pre-Postgres SQLite file (imported once, kept as a rollback copy)
└── container-receipts/   ← receipt files    (preserved across deploys)
```

```bash
mkdir -p /home/youruser/finance-hub
cd /home/youruser/finance-hub
curl -O https://raw.githubusercontent.com/phani05353/myfinancehub/main/deploy.sh
chmod +x deploy.sh
./deploy.sh
```

What the script does:

1. **Pulls** the latest code (clones first run, `git pull` after)
2. **Builds** the app image (`home-finance`)
3. **Ensures** a private docker network exists (`home-finance-net`)
4. **Starts Temporal** (`temporalio/auto-setup:1.24.2`) — Web UI exposed on **:8090**
5. **Starts the app** wired to Temporal — exposed on **:3090**
6. **Verifies** both containers are running

Re-run `./deploy.sh` any time to pull the latest code and rebuild — data is preserved.

**Ports:**
- `:3090` — the app
- `:8090` — Temporal Web UI (workflows, schedules, history)

VAPID keys are generated and persisted in the database on first boot — no manual setup.

### Database (shared Postgres)

The data lives in the `finance` database on the homelab's shared Postgres (`homelab-shared-db`). home-lab-utils creates the database and two roles from the `FINANCE_PG_PASSWORD` and `FINANCE_RO_PG_PASSWORD` secrets; set the **same** values here. `finance` owns the tables; `finance_ro` can only read the tables the Ask feature may see.

- Before the deploy touches the running app it checks both logins, and that every value in the SQLite file fits Postgres ([db/check-sqlite.js](db/check-sqlite.js)). If not, it stops and the old app keeps running. Afterwards it waits for `/health` and fails if the new app never answers. Deploy home-lab-utils first: it creates the database.
- **Moving from SQLite is automatic.** The first start on an empty database copies `container-data/finance.db` in one transaction, checks the row counts and the total of all amounts, and refuses to start if they differ. It also refuses an empty database with no SQLite file, which usually means the data folder is not mounted (`ALLOW_EMPTY_DB=1` for a new install). The SQLite file is only read. Everyone signs in once more.
- **Going back:** deploy the last commit before the move. It uses the untouched SQLite file, so anything entered since the move is missing there. The reverse also holds: what you enter in SQLite after going back is **not** picked up when you move to Postgres again, unless you import again as below.
- **Importing again** (only if nothing worth keeping was entered since): stop the app, drop and recreate the `finance` database, start the app.

---

## Enabling HTTPS for Push

Web Push is a **secure-context-only** browser API. Both iOS Safari and desktop browsers reject `pushManager.subscribe()` over plain HTTP unless the host is `localhost`. To make push work for your homelab from any device, you need HTTPS.

**Recommended: Tailscale serve.** Free, real Let's Encrypt cert auto-managed, end-to-end encrypted between your devices, no router port forwards, no public exposure.

```bash
# On the homelab host
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up        # opens an auth URL — sign in

# In the Tailscale admin console → DNS:
#   1. Enable MagicDNS (if not already)
#   2. Enable HTTPS Certificates

# Expose the finance app over HTTPS on your tailnet (NOT publicly):
sudo tailscale serve --bg --https=443 http://localhost:3090
sudo tailscale serve status   # prints your https://<machine>.<tail-net>.ts.net URL
```

Install the **Tailscale iOS app** and sign in with the same account. Your iPhone joins your tailnet — open the HTTPS URL from above in Safari and you'll get a valid cert. Push notifications work after that.

Alternatives if you don't want Tailscale: Cloudflare Tunnel with a domain, or `mkcert` with a self-signed root CA installed on every device.

---

## How to Subscribe to Push Notifications

Web Push works on **iOS 16.4+ and all modern Android / desktop browsers**, but **only when the app is installed as a PWA and served over HTTPS** (see [Enabling HTTPS for Push](#enabling-https-for-push)).

### iOS / iPad (Safari)

1. Open the app URL (`http://your-homelab-ip:3090`) in **Safari**
2. Tap the **Share** button (square with arrow) → **Add to Home Screen** → **Add**
3. Open the installed app from the home screen (not Safari)
4. Tap the **avatar in the top-right** (or **Edit Profile** in the sidebar)
5. On the **🔔 Push Notifications** row, tap **Enable**
6. Tap **Allow** when iOS asks for permission
7. Tap **Send test notification** — you should get a banner within ~2 seconds
8. Repeat on each device you want notifications on (iPhone, iPad, laptop — each subscribes independently)

### Android (Chrome / Edge / Firefox)

1. Open the app URL in Chrome
2. Tap the menu (⋮) → **Install app** (or **Add to Home Screen**)
3. Open the installed app
4. Tap your avatar → **Edit Profile**
5. Tap **Enable** on the Push Notifications row → **Allow**
6. Tap **Send test notification** to verify

### Desktop (Chrome / Edge / Firefox)

1. Open the app URL
2. Look for the **install icon** in the URL bar (`⊕` or a small computer icon) and click **Install**
3. From the installed app, click your avatar → **Edit Profile**
4. Click **Enable** on Push Notifications → **Allow**

### Troubleshooting

- **"Not supported in this browser"** — you're viewing it inside a regular browser tab. Install the PWA first.
- **Permission denied** — iOS / browser blocked push at the OS level. Settings → Notifications → [Your app] → allow.
- **Enabled but never receiving** — open Temporal UI at `:8090`, click **Schedules**, find a workflow, click **Trigger Immediately**. If it fires (visible in **Workflows** tab) and you still don't get a notification, the subscription is dead — disable and re-enable in the app to refresh the endpoint.
- **Test notification works but scheduled ones don't** — check that your homelab clock is in the timezone you expect. Cron expressions in [temporal/worker.js](temporal/worker.js) use the Temporal server's local time.

### Per-Device, Per-User

Each device on each browser subscribes separately. Phone notifications and laptop notifications are independent — disabling on one doesn't disable the other. Subscriptions are tied to your user, so when you sign in on a new device the prior subscription doesn't carry over (each device must opt in once).

To stop notifications on a device: open Edit Profile → tap **Disable**. The subscription is removed both from the server and from the browser.

---

## Watching the Workflows

Open **http://your-homelab-ip:8090** to see the Temporal Web UI.

- **Workflows tab** — every run (succeeded / failed / running), full input/output, retry attempts, per-activity timing. This includes the event-driven `sendPushWorkflow` runs that fire on each transaction add and the per-trip `tripDetectionWorkflow` runs spawned by the daily scanner.
- **Schedules tab** — ten cron jobs registered automatically by the worker on startup:
  - `bills-daily` (08:00 daily)
  - `price-hikes-daily` (09:00 daily)
  - `budget-threshold-daily` (20:00 daily)
  - `savings-nudge` (19:00 every 3 days)
  - `daily-recap` (21:00 daily)
  - `weekly-insights` (Sunday 18:00)
  - `month-end-close` (1st of month, 08:00)
  - `trip-detection` (06:00 daily)
  - `push-cleanup` (every 3 days, 04:00)
- **Trigger Immediately** — useful to test a workflow without waiting for its cron. Each schedule has a button on its detail page.

Schedule definitions live in [temporal/worker.js](temporal/worker.js#L12). Edit cron expressions there and the worker re-registers on next start (idempotent via `ensureSchedule`).

---

## Project Structure

```
myfinancehub/
├── server.js                 # Express API + app entry point + worker bootstrap
├── temporal/                 # Temporal workflow engine integration
│   ├── activities.js         # I/O units: DB queries, push sending
│   ├── workflows.js          # Workflow definitions (deterministic, no I/O)
│   └── worker.js             # Worker + schedule registration
├── db/
│   ├── schema.pg.sql         # Database schema (auto-applied on startup)
│   ├── pg.js                 # Async Postgres access (prepare/get/all/run, transactions)
│   ├── import-sqlite.js      # One-time copy of the old SQLite data
│   ├── check-sqlite.js       # Finds values in it that Postgres cannot take
│   └── schema.sql            # The old SQLite schema (only used to test the import)
├── public/
│   ├── index.html            # SPA shell
│   ├── manifest.json         # PWA manifest
│   ├── sw.js                 # Service worker — push event handler
│   ├── css/style.css
│   └── js/
│       ├── app.js            # Shared utilities, router, dashboard, push subscribe
│       ├── transactions.js
│       ├── budget.js
│       ├── subscriptions.js
│       ├── reminders.js
│       ├── charts.js
│       ├── yearreview.js
│       ├── rules.js
│       └── import.js
├── scripts/
│   └── generate-icons.py     # Regenerates PWA icons from the homepage logo design
├── data/                     # Pre-Postgres SQLite file, if any (gitignored)
├── uploads/receipts/         # Receipt files (gitignored)
├── deploy.sh                 # Two-container homelab deploy
├── Dockerfile                # Debian slim for Temporal SDK compatibility
└── docker-compose.yml        # Optional alternative to deploy.sh
```

---

## API Reference

All `/api/*` routes require an active session cookie. Admin-only routes are noted.

### Health

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Returns `{ status: "healthy" }` — used by Docker HEALTHCHECK |

### Auth (Authentik OIDC)

| Method | Path | Description |
|---|---|---|
| GET  | `/auth/login` | Start the OIDC flow — redirects to Authentik (PKCE + state + nonce) |
| GET  | `/auth/callback` | OIDC redirect target — validates the code, provisions/links the user, opens the session |
| GET  | `/auth/logout` | Destroy the session (and bounce through Authentik's end-session endpoint if configured) |
| POST | `/auth/profile` | Update display name |
| GET  | `/api/auth/me` | Current user `{ username, role, display_name }` |

### Push Notifications

| Method | Path | Description |
|---|---|---|
| GET  | `/api/push/vapid-public-key` | The server's VAPID public key (for `pushManager.subscribe`) |
| POST | `/api/push/subscribe` | Register a device subscription |
| POST | `/api/push/unsubscribe` | Remove a device subscription |
| GET  | `/api/push/status` | Count of active subscriptions for the current user |
| POST | `/api/push/test` | Send a one-off "test" notification to all of this user's devices |

### Transactions & Receipts

| Method | Path | Description |
|---|---|---|
| GET | `/api/transactions` | List — params: `month`, `year`, `date`, `payee`, `category`, `search`, `limit`, `offset` |
| GET | `/api/transactions/:id` | Get single transaction |
| POST | `/api/transactions` | Create (rules auto-applied) |
| PUT | `/api/transactions/:id` | Update |
| DELETE | `/api/transactions/:id` | Delete (cleans up the receipt file too) |
| GET | `/api/transactions/summary` | `{ income, expenses, net }` for a month |
| POST | `/api/transactions/:id/receipt` | Upload receipt (≤10 MB) |
| DELETE | `/api/transactions/:id/receipt` | Remove attached receipt |
| POST | `/api/receipts/ocr` | OCR a receipt image (in-memory, not stored) → `{ payee, amount, confidence }` |

`POST /api/transactions` accepts an optional `X-Push-Endpoint` header — when present, the server excludes that endpoint from the cross-device transaction-added notification, so the originating device doesn't ding itself.

### Budgets & Categories

| Method | Path | Description |
|---|---|---|
| GET | `/api/budgets` | List monthly budgets |
| GET | `/api/budgets/status` | Spent vs budget per category for a month |
| POST | `/api/budgets` | Upsert a budget |
| DELETE | `/api/budgets/:id` | Remove a budget |
| GET | `/api/categories` | List categories |
| POST | `/api/categories` | Add a category |
| DELETE | `/api/categories/:name` | Remove a category |
| GET | `/api/payees` | Distinct payee names |
| GET | `/api/payees/suggest-category` | Smart category suggestion for a given payee |
| GET | `/api/income/paychecks` | Every earner's saved paycheck with `last_date` / `next_date`, plus a `suggestion` from the latest income while none are saved |
| POST | `/api/income/paychecks` | Save a new paycheck `{ person_id, payee, amount, category, notes, frequency }` (admin) |
| PUT | `/api/income/paychecks/:id` | Update a paycheck, e.g. after a raise (admin) |
| DELETE | `/api/income/paychecks/:id` | Remove a paycheck (admin) |

### Savings Goals

| Method | Path | Description |
|---|---|---|
| GET | `/api/savings-goals` | List goals — `?active=1` for active only |
| GET | `/api/savings-goals/:id` | Get one |
| POST | `/api/savings-goals` | Create a goal (`name`, `target_amount`, optional `saved_amount`, `target_date`, `notes`) |
| PUT | `/api/savings-goals/:id` | Update a goal (any field, incl. `active` to archive) |
| DELETE | `/api/savings-goals/:id` | Delete a goal |
| POST | `/api/savings-goals/:id/contribute` | Add a contribution (`amount`; negative allowed for corrections) — returns `{ goal, reached }` |

### Subscriptions

| Method | Path | Description |
|---|---|---|
| GET | `/api/subscriptions` | List — `?active=1` for active only |
| GET | `/api/subscriptions/detect` | Suggest subscriptions from transaction history |
| GET | `/api/subscriptions/price-alerts` | Active subscriptions whose most recent charge exceeds expected |
| GET | `/api/subscriptions/:id` | Get one |
| POST | `/api/subscriptions` | Create |
| PUT | `/api/subscriptions/:id` | Update |
| DELETE | `/api/subscriptions/:id` | Delete |
| POST | `/api/subscriptions/:id/pay` | Mark paid — advances date, creates a transaction if none exists |

### Reminders

| Method | Path | Description |
|---|---|---|
| GET | `/api/reminders` | List — params: `paid`, `upcoming_days` |
| GET | `/api/reminders/detect` | Suggest recurring bills from history |
| GET | `/api/reminders/:id` | Get one |
| POST | `/api/reminders` | Create |
| PUT | `/api/reminders/:id` | Update |
| DELETE | `/api/reminders/:id` | Delete |
| POST | `/api/reminders/:id/pay` | Mark paid — rolls recurring date, creates a transaction if none exists |

### Charts & Analytics

| Method | Path | Description |
|---|---|---|
| GET | `/api/charts/category-breakdown` | Spending by category for a month |
| GET | `/api/charts/category-monthly` | Per-category over N months (for sparklines) |
| GET | `/api/charts/category-trend` | Daily per-category spending over N months |
| GET | `/api/charts/payee-trend` | Daily spending for one payee over N months |
| GET | `/api/charts/monthly-by-payee` | Spending by payee for a month |
| GET | `/api/charts/spending-trend` | Income vs expenses over N months |
| GET | `/api/charts/spending-heatmap` | Daily expense totals for a year — `?year=YYYY` |
| GET | `/api/charts/available-months` | Months with transaction data |
| GET | `/api/year-review/:year` | Aggregated year-end stats, plus `by_person` / `monthly_by_person` |
| GET | `/api/charts/person-monthly` | Income and spending per person per month — `?months=N` or `?range=ytd` |
| GET | `/api/charts/category-by-person` | Spending per category per person — `?month=YYYY-MM` |

Every chart and report above (and `/api/transactions`, `/api/transactions/summary`, `/api/budgets/status`, `/api/subscriptions`) takes `?person=<id>|shared|me`.

### Household people

| Method | Path | Description |
|---|---|---|
| GET | `/api/people` | Household people (`?all=1` includes inactive), the Shared bucket, and which one is you |
| GET | `/api/people/summary` | Income / spending / net per person — `?month=YYYY-MM` or `?year=YYYY` |
| GET | `/api/people/logins` | Logins that can be linked to a person |
| POST | `/api/people` | Add a person `{ name, color?, user_id? }` (admin) |
| PUT | `/api/people/:id` | Rename, recolour, link/unlink a login, deactivate (admin) |
| DELETE | `/api/people/:id` | Remove a person; their entries move to `?into=<id>` or Shared (admin) |

### Rules Engine

| Method | Path | Description |
|---|---|---|
| GET | `/api/rules` | List rules |
| POST | `/api/rules` | Create a rule |
| PUT | `/api/rules/:id` | Update or toggle a rule |
| DELETE | `/api/rules/:id` | Delete a rule |
| POST | `/api/rules/apply` | Bulk-apply all enabled rules to existing transactions |

### Import / Export

| Method | Path | Description |
|---|---|---|
| POST | `/api/import/csv` | Upload and import a CSV file |
| GET | `/api/export/csv` | Download all transactions as CSV |

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port the server listens on |
| `SESSION_SECRET` | auto-generated | Signs session cookies. Auto-persisted in the database on first boot. |
| `FINANCE_PG_PASSWORD` | — | Password of the `finance` role on `homelab-shared-db`. Required unless `FINANCE_DATABASE_URL` is set. |
| `FINANCE_RO_PG_PASSWORD` | — | Password of the read-only `finance_ro` role. Ask, the weekly digest and the agent summary need it. |
| `FINANCE_PG_HOST` | `homelab-shared-db` | Postgres host for the two passwords above |
| `ALLOW_EMPTY_DB` | — | Set to `1` for the first start of a new install (empty database, no SQLite file to import) |
| `FINANCE_DATABASE_URL`, `FINANCE_RO_DATABASE_URL` | — | Full connection URLs, instead of the passwords (local development) |
| `TEMPORAL_ADDRESS` | `localhost:7233` | gRPC address of the Temporal server |
| `TEMPORAL_NAMESPACE` | `default` | Temporal namespace |
| `TEMPORAL_DISABLED` | — | Set to `1` to skip starting the worker entirely |
| `VAPID_SUBJECT` | `mailto:admin@home-finance.local` | Subject used in VAPID JWTs sent to push services |
| `NODE_ENV` | — | Set to `production` in the Docker image |
| `LLM_BASE_URL` | `http://10.10.30.11:8000/v1` | Base URL of the local [oMLX](https://github.com/jundot/omlx) server, shared by receipt extraction and **Ask**. OpenAI-compatible, so it must end in `/v1`. Use the homelab host IP so the container can reach it. |
| `LLM_API_KEY` | — | **Required secret.** oMLX authenticates every request (Ollama did not); sent as `Authorization: Bearer <key>`. Keep it in `finance.env` / a repo Secret — never commit it. |
| `LLM_MODEL` | `gemma3:4b` | Vision-capable model used for Temporal receipt extraction. See the alias note below. |
| `LLM_TIMEOUT_MS` | `120000` | Abort a receipt-extraction call after this many milliseconds (vision decoding is slow). |
| `NLQUERY_LLM_BASE_URL` | falls back to `LLM_BASE_URL` | Optional per-feature override so **Ask** can point at a different oMLX box. |
| `NLQUERY_LLM_MODEL` | `gemma3:4b` | Model used to translate questions → read-only SQL and summarise results. |
| `NLQUERY_LLM_TIMEOUT_MS` | `30000` | Abort the **Ask** model call after this many milliseconds (a user is waiting, so much lower than the receipt timeout). |
| `NLQUERY_ENABLED` | `1` | Set to `0`/`false`/`off` to disable the Ask endpoint entirely. |
| `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS`, `LLM_URL` | — | **Deprecated.** Ollama-era names, still honored as fallbacks only so a mid-migration deploy keeps working. Delete them once the vars above are set. |

### Local AI — oMLX

Both AI features (receipt extraction and **Ask**) call a local
[oMLX](https://github.com/jundot/omlx) server on the homelab Mac mini. oMLX
replaced Ollama on 2026-07-29: it is **OpenAI-compatible, not Ollama-compatible**
— it serves `POST /v1/chat/completions` on port **8000** and does **not** serve
`/api/generate`, and unlike Ollama it **requires an API key**.

Setup on the Mac mini:

1. **Bind it to the LAN.** Set `server.host` to `"0.0.0.0"` in
   `~/.omlx/settings.json`. oMLX binds `127.0.0.1` by default, so a fresh install
   is unreachable from the app container. (This replaces the old
   `OLLAMA_HOST=0.0.0.0` step.)
2. **Download the model** from the oMLX admin panel — there is no `ollama pull`.
   Models land in `~/.omlx/models`. The installed model is
   `mlx-community/gemma-3-4b-it-qat-4bit`, served as `gemma-3-4b-it-qat-4bit`.
3. **Create an alias** named `gemma3:4b` for it in the admin panel. Every
   `*_MODEL` value in this repo is that alias, so if the alias is missing the
   calls fail with an unknown-model error — recreate it, or set the `*_MODEL`
   variables to the real id above.
4. **Issue an API key** and set it as `LLM_API_KEY`.

Vision/receipt extraction works the same as it did under Ollama.

### Ask — natural-language queries

The **Ask** view lets you ask plain-English questions about your finances ("how
much did I spend on coffee since March?"). A local
[oMLX](https://github.com/jundot/omlx)
model translates the question into a **single read-only `SELECT`**, which the
server validates and runs against a **read-only** Postgres role — writes and
multi-statement injection are rejected, and Postgres itself refuses any write or
any table the feature may not see. The
answer is shown as a one-line summary, a results table, and (when the shape is
numeric) a chart. Your data never leaves the homelab. If oMLX is unreachable the
view degrades gracefully with a clear message (`Is oMLX running?` — check
`server.host` and the API key first); same when `NLQUERY_ENABLED=0`.

VAPID public/private keys are generated on first boot and persisted in the database. You don't need to set them as env vars.

---

## Screenshots

<img width="1581" height="878" alt="Dashboard" src="https://github.com/user-attachments/assets/99bece77-4216-437b-b9ce-fb9744137dd3" />
<img width="1623" height="877" alt="Transactions" src="https://github.com/user-attachments/assets/cd1bffed-0e95-47b5-8d6e-f6b3a4a74fba" />
<img width="1594" height="872" alt="Charts" src="https://github.com/user-attachments/assets/6153274c-f8a0-4516-bde8-e8f7e1b88fc9" />
<img width="647" height="581" alt="Screenshot 2026-06-13 at 4 20 08 AM" src="https://github.com/user-attachments/assets/239430b9-d05d-4f2b-983c-27806ea7bf25" />

