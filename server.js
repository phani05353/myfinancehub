require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { Issuer, generators } = require('openid-client');
const { poolDb, financeUrl } = require('./db/pg');
const { importFromSqlite } = require('./db/import-sqlite');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const path = require('path');
const fs = require('fs');
const webpush = require('web-push');
const { createWorker } = require('tesseract.js');
const { normalizePayee, resolvePayee, mergeLikePayees } = require('./lib/payee');
const { SHARED_COLOR, nextColor, normalizePerson, parsePersonId, personFilter,
        personNameForUser, matchPersonByName } = require('./lib/people');

const app = express();
// The app is reachable on two origins: the LAN host (plain HTTP) and a Tailscale
// HTTPS hostname that proxies in over loopback. Trusting the loopback proxy makes
// req.protocol reflect X-Forwarded-Proto (https from Tailscale) so the OIDC
// redirect_uri we build matches the origin the request actually came in on.
app.set('trust proxy', 'loopback');

// Express 4 only catches errors THROWN by a handler; a rejected promise from an
// async one is never seen and, on Node 15+, crashes the process. Every route
// does database work and the database is async, so route each handler's
// rejection to next(err) instead. Error handlers (4 arguments) and routers are
// passed through untouched; app.get('setting') with one argument is the
// settings getter, not a route.
function catchAsync(fn) {
  if (Array.isArray(fn)) return fn.map(catchAsync);
  if (typeof fn !== 'function' || fn.length >= 4 || fn.handle) return fn;
  return function asyncRoute(req, res, next) {
    const out = fn.call(this, req, res, next);
    if (out && typeof out.then === 'function') out.catch(next);
    return out;
  };
}
for (const method of ['get', 'post', 'put', 'patch', 'delete', 'all', 'use']) {
  const register = app[method].bind(app);
  app[method] = (...args) =>
    (method === 'get' && args.length === 1) ? register(...args) : register(...args.map(catchAsync));
}
const PORT = process.env.PORT || 3000;
const SQLITE_PATH = path.join(__dirname, 'data', 'finance.db');   // pre-Postgres DB, imported once
const SCHEMA_PATH = path.join(__dirname, 'db', 'schema.pg.sql');

const crypto = require('crypto');

// ─── DB INIT ──────────────────────────────────────────────────────────────────
// The data lives in the `finance` database on the homelab's shared Postgres
// (homelab-shared-db). Every db call is async: see db/pg.js.

const DATABASE_URL = financeUrl();
if (!DATABASE_URL) {
  console.error('No database configured: set FINANCE_PG_PASSWORD (homelab) or FINANCE_DATABASE_URL.');
  process.exit(1);
}
const db = poolDb(DATABASE_URL);

// A SEPARATE, strictly READ-ONLY connection pool. The natural-language query
// feature (/api/query) runs LLM-generated SQL only through this pool, so even if
// the statement validator were somehow bypassed, Postgres itself refuses any
// write: the finance_ro role has SELECT only and default_transaction_read_only.
// A statement timeout stops a runaway generated query from pinning the DB.
let _readonlyDb = null;
function getReadonlyDb() {
  if (_readonlyDb) return _readonlyDb;
  const url = financeUrl({ readonly: true });
  if (!url) throw new Error('no read-only database configured (FINANCE_RO_PG_PASSWORD)');
  _readonlyDb = poolDb(url, { max: 3, statementTimeoutMs: 10000 });
  return _readonlyDb;
}

let sessionSecret;
let vapidPublic, vapidPrivate;

const UPSERT_SETTING =
  'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';

// Runs once at startup, before the server listens (see STARTUP at the bottom).
async function initDb() {
  // Idempotent: every statement is IF NOT EXISTS / CREATE OR REPLACE.
  await db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));

  // First boot on Postgres: copy everything over from the old SQLite file.
  const imported = await importFromSqlite(db, SQLITE_PATH);
  if (imported) {
    console.log(`[db] imported SQLite data: ${JSON.stringify(imported.counts)}`);
  } else if (!fs.existsSync(SQLITE_PATH) && process.env.ALLOW_EMPTY_DB !== '1' &&
             !await db.prepare('SELECT 1 FROM app_settings LIMIT 1').get()) {
    // Never started before AND no old database to bring over: a brand-new
    // install, or the data folder is not mounted. Starting anyway would show an
    // empty ledger and, from then on, skip the import for good.
    throw new Error(`the database is empty and there is no ${SQLITE_PATH} to import. ` +
      'If this is a new install set ALLOW_EMPTY_DB=1 for the first start; otherwise check the data mount.');
  }

  // Persist session secret in DB so it survives container restarts
  sessionSecret = (await db.prepare("SELECT value FROM app_settings WHERE key = 'session_secret'").get())?.value;
  if (!sessionSecret) {
    sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
    await db.prepare(UPSERT_SETTING).run('session_secret', sessionSecret);
  }
  sessionMiddleware = makeSessionMiddleware(sessionSecret);

  // ─── WEB PUSH (VAPID auto-generated and persisted on first boot) ────────────
  vapidPublic  = (await db.prepare("SELECT value FROM app_settings WHERE key = 'vapid_public'").get())?.value;
  vapidPrivate = (await db.prepare("SELECT value FROM app_settings WHERE key = 'vapid_private'").get())?.value;
  if (!vapidPublic || !vapidPrivate) {
    const keys = webpush.generateVAPIDKeys();
    vapidPublic  = keys.publicKey;
    vapidPrivate = keys.privateKey;
    await db.prepare(UPSERT_SETTING).run('vapid_public', vapidPublic);
    await db.prepare(UPSERT_SETTING).run('vapid_private', vapidPrivate);
    console.log('Generated new VAPID keypair for Web Push.');
  }
  // Apple's APNs is strict about the VAPID `sub` claim — it rejects `.local`
// TLDs and any obviously fake-looking subject. example.com is RFC-reserved
// and universally accepted.
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    vapidPublic,
    vapidPrivate
  );

  // Seed categories table from existing transaction data
  await db.prepare(`
    INSERT INTO categories (name)
    SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL AND category != ''
    ON CONFLICT DO NOTHING
  `).run();

  // Fix income transactions stored as 'Unknown' payee — use category instead
  await db.prepare(`
    UPDATE transactions
    SET payee = COALESCE(NULLIF(category, ''), 'Income')
    WHERE amount > 0
      AND (payee = 'Unknown' OR payee = '' OR payee IS NULL)
  `).run();

  // Collapse payees that differ only by case/whitespace ("AMAZON" / "Amazon " /
  // "amazon") onto a single spelling. Idempotent — a no-op once the data is clean.
  const merged = await mergeLikePayees(db);
  if (merged.groups > 0) {
    console.log(`[payees] merged ${merged.rows} transaction(s) across ${merged.groups} payee group(s)`);
  }
}

// Send a push payload to every saved subscription. Cleans up dead endpoints
// and returns per-endpoint error details so failures are debuggable.
async function sendPushToAll(payload) {
  const subs = await db.prepare('SELECT * FROM push_subscriptions').all();
  if (subs.length === 0) return { sent: 0, failed: 0, errors: [] };
  let sent = 0, failed = 0;
  const errors = [];
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload)
      );
      await db.prepare('UPDATE push_subscriptions SET last_seen = sl_datetime() WHERE id = ?').run(s.id);
      sent++;
    } catch (err) {
      const code = err.statusCode;
      const body = err.body || err.message || String(err);
      const host = (() => { try { return new URL(s.endpoint).host; } catch (_) { return 'unknown'; } })();
      console.error(`[web-push] FAIL host=${host} code=${code} body=${body}`);
      if (code === 404 || code === 410) {
        await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
      }
      errors.push({ host, statusCode: code || null, body: String(body).slice(0, 300) });
      failed++;
    }
  }));
  return { sent, failed, errors };
}
// Send a push to every subscription EXCEPT one (used to avoid notifying the
// device that just performed the action). Pass null/undefined to send to all.
async function sendPushExcept(excludeEndpoint, payload) {
  const subs = excludeEndpoint
    ? await db.prepare('SELECT * FROM push_subscriptions WHERE endpoint != ?').all(excludeEndpoint)
    : await db.prepare('SELECT * FROM push_subscriptions').all();
  if (subs.length === 0) return { sent: 0, failed: 0, errors: [] };
  let sent = 0, failed = 0;
  const errors = [];
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload)
      );
      await db.prepare('UPDATE push_subscriptions SET last_seen = sl_datetime() WHERE id = ?').run(s.id);
      sent++;
    } catch (err) {
      const code = err.statusCode;
      if (code === 404 || code === 410) {
        await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
      }
      errors.push({ statusCode: code, body: String(err.body || err.message).slice(0, 200) });
      failed++;
    }
  }));
  return { sent, failed, errors };
}

module.exports.sendPushToAll = sendPushToAll;
module.exports.sendPushExcept = sendPushExcept;
module.exports.db = db;

// 0/1 for the INTEGER flag columns, from whatever JSON sent (true, 1, "1", "0"…).
const toFlag = v => (v === true || parseInt(v, 10) ? 1 : 0);

// Row ids are integers. SQLite simply matched nothing for /…/abc or an id past
// the integer range; Postgres raises an error, so answer 404 up front. Saved
// paychecks are the one resource with its own (hex) ids.
app.param('id', (req, res, next, id) => {
  if (req.path.startsWith('/api/income/paychecks/')) return next();
  if (/^\d{1,10}$/.test(id) && Number(id) <= 2147483647) return next();
  res.status(404).json({ error: 'Not found' });
});

// ─── RULES ENGINE ─────────────────────────────────────────────────────────────

async function applyRules(txData) {
  const rules = await db.prepare(
    'SELECT * FROM rules WHERE enabled = 1 ORDER BY priority DESC, id ASC'
  ).all();

  let category = txData.category || null;
  // undefined = no rule assigned a person (caller keeps its own default).
  let person_id;

  for (const rule of rules) {
    if (!matchRule(rule, txData)) continue;
    if (rule.action_type === 'set_category') category = rule.action_value;
    if (rule.action_type === 'set_person') {
      person_id = rule.action_value === 'shared' ? null : (Number(rule.action_value) || undefined);
    }
  }

  return { category, person_id };
}

function matchRule(rule, tx) {
  const op  = rule.condition_op;
  const raw = rule.condition_value;

  if (rule.condition_field === 'amount') {
    const amt = parseFloat(tx.amount);
    const val = parseFloat(raw);
    if (isNaN(amt) || isNaN(val)) return false;
    if (op === 'gt')  return amt >  val;
    if (op === 'lt')  return amt <  val;
    if (op === 'gte') return amt >= val;
    if (op === 'lte') return amt <= val;
    if (op === 'eq')  return amt === val;
    return false;
  }

  const field = String(tx[rule.condition_field] || '').toLowerCase();
  const val   = raw.toLowerCase();
  if (op === 'contains')    return field.includes(val);
  if (op === 'equals')      return field === val;
  if (op === 'starts_with') return field.startsWith(val);
  if (op === 'ends_with')   return field.endsWith(val);
  return false;
}

// ─── MULTER ───────────────────────────────────────────────────────────────────

const upload = multer({ dest: path.join(__dirname, 'uploads') });

const receiptStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads', 'receipts');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    // SECURITY: req.params.id is attacker-controlled (Express decodes %2F), and
    // multer joins this name onto the receipts dir BEFORE the route handler runs
    // its tx-existence check. Without this guard a value like "..%2F..%2Fevil"
    // escapes the uploads directory (path traversal write). Transaction ids are
    // always integers, so reject anything else outright.
    if (!/^\d+$/.test(String(req.params.id))) {
      return cb(new Error('Invalid transaction id'));
    }
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `receipt-${req.params.id}-${Date.now()}${ext}`);
  }
});
const receiptUpload = multer({
  storage: receiptStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'];
    cb(null, allowed.includes(path.extname(file.originalname).toLowerCase()));
  }
});

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Baseline security response headers. Deliberately minimal so it cannot break the
// existing UI (which relies on inline handlers): no script/style CSP — only
// clickjacking (frame) protection plus MIME-sniff and referrer hardening.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});

// Persist sessions in Postgres so they survive restarts/redeploys. The default
// in-memory MemoryStore drops every session on restart — so each deploy logged
// everyone out — and leaks memory over time. connect-pg-simple creates and
// manages its own `session` table. The middleware is built in initDb(), once
// the persisted secret is loaded; the server only listens after that.
const PgStore = require('connect-pg-simple')(session);
let sessionMiddleware = null;
function makeSessionMiddleware(secret) {
  return session({
    store: new PgStore({
      pool: db.pool,
      tableName: 'session',
      createTableIfMissing: true,
      pruneSessionInterval: 15 * 60      // sweep expired rows every 15 min
    }),
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',                  // sent on the top-level redirect back to /auth/callback
      // 'auto' (with trust proxy set above) marks the cookie Secure only when the
      // request actually arrived over HTTPS — so the Tailscale origin gets a Secure
      // cookie while the plain-HTTP LAN origin still works. Hardcoding secure:true
      // would break LAN login; omitting it left the HTTPS cookie sendable over HTTP.
      secure: 'auto',
      maxAge: 7 * 24 * 60 * 60 * 1000   // 7 days
    }
  });
}
app.use((req, res, next) => sessionMiddleware(req, res, next));

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────────

app.get('/health', (req, res) => res.json({ status: 'healthy' }));

// ─── WEEKLY DIGEST (token-gated, read-only) ───────────────────────────────────
// Read-only weekly finance AGGREGATES for the homelab's Sunday digest workflow,
// which fetches this over the LAN, narrates it with the local LLM, and pushes a
// notification card. Returns ONLY aggregates (totals, deltas, top categories) — never
// raw transactions. Gated by a bearer token (DIGEST_TOKEN, host-managed in
// finance.env); unset = endpoint disabled (503). Registered BEFORE requireAuth
// so the worker reaches it without an OIDC session. Uses the strictly read-only
// DB handle for defence in depth.
function digestTokenState(req) {
  const expected = process.env.DIGEST_TOKEN;
  if (!expected) return 'disabled';
  const hdr = req.get('authorization') || '';
  const m = hdr.match(/^Bearer\s+(.+)$/i);
  const provided = (m ? m[1] : req.get('x-digest-token') || '').trim();
  if (!provided) return 'missing';
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // timingSafeEqual requires equal lengths; unequal length is already a mismatch.
  if (a.length !== b.length) return 'bad';
  return crypto.timingSafeEqual(a, b) ? 'ok' : 'bad';
}

app.get('/api/digest', async (req, res) => {
  const state = digestTokenState(req);
  if (state === 'disabled') return res.status(503).json({ error: 'digest endpoint disabled (DIGEST_TOKEN unset)' });
  if (state !== 'ok') return res.status(401).json({ error: 'unauthorized' });

  try {
    const rdb = getReadonlyDb();
    // Two 7-day windows for the week-over-week delta. Dates are 'YYYY-MM-DD', so
    // left(date, 10) drops any time component before the string comparison.
    const cur  = "left(date, 10) > sl_date('-7 days')  AND left(date, 10) <= sl_date()";
    const prev = "left(date, 10) > sl_date('-14 days') AND left(date, 10) <= sl_date('-7 days')";

    const totals = await rdb.prepare(`
      SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) END), 0) AS spent,
             COALESCE(SUM(CASE WHEN amount > 0 THEN amount     END), 0) AS income,
             COUNT(*) AS "txCount"
      FROM transactions WHERE ${cur}
    `).get();

    const spentPrev = (await rdb.prepare(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM transactions WHERE amount < 0 AND ${prev}`
    ).get()).total;

    const topCategories = (await rdb.prepare(`
      SELECT COALESCE(category, 'Uncategorized') AS cat, SUM(ABS(amount)) AS total
      FROM transactions WHERE amount < 0 AND ${cur}
      GROUP BY cat ORDER BY total DESC LIMIT 5
    `).all()).map(c => ({ cat: c.cat, total: c.total, pct: totals.spent > 0 ? (c.total / totals.spent) * 100 : 0 }));

    const biggestExpense = await rdb.prepare(`
      SELECT payee, ABS(amount) AS amount, date, category
      FROM transactions WHERE amount < 0 AND ${cur}
      ORDER BY ABS(amount) DESC LIMIT 1
    `).get() || null;

    const range = await rdb.prepare("SELECT sl_date('-6 days') AS start, sl_date() AS end").get();
    const spent = totals.spent, income = totals.income, net = income - spent;
    const byPerson = await splitByPerson(rdb, cur, []);

    res.json({
      generatedAt: new Date().toISOString(),
      rangeStart: range.start,
      rangeEnd: range.end,
      spent, income, net,
      txCount: totals.txCount,
      savingsRate: income > 0 ? (net / income) * 100 : null,
      spentPrev,
      spentDeltaPct: spentPrev > 0 ? ((spent - spentPrev) / spentPrev) * 100 : null,
      topCategories,
      biggestExpense,
      byPerson
    });
  } catch (err) {
    console.error('digest endpoint failed:', err);
    res.status(500).json({ error: 'digest query failed' });
  }
});

// ─── AGENT SUMMARY (token-gated, read-only) ───────────────────────────────────
// Topic-scoped finance AGGREGATES for the homelab's central agent, which fetches
// these over the LAN on demand. Returns ONLY aggregates and top-N summaries —
// never raw transaction rows (the sole description fragment allowed is the
// truncated merchant name on the `biggest` topic). Gated by its OWN bearer token
// (AGENT_TOKEN, host-managed in finance.env — deliberately separate from
// DIGEST_TOKEN); unset = endpoint disabled (503). Registered BEFORE requireAuth
// so the agent reaches it without an OIDC session. Uses the strictly read-only
// DB handle for defence in depth.
function agentTokenState(req) {
  const expected = process.env.AGENT_TOKEN;
  if (!expected) return 'disabled';
  const hdr = req.get('authorization') || '';
  const m = hdr.match(/^Bearer\s+(.+)$/i);
  const provided = (m ? m[1] : req.get('x-agent-token') || '').trim();
  if (!provided) return 'missing';
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // timingSafeEqual requires equal lengths; unequal length is already a mismatch.
  if (a.length !== b.length) return 'bad';
  return crypto.timingSafeEqual(a, b) ? 'ok' : 'bad';
}

// `window` query param → whole days, default 30, clamped to 1..365.
function clampAgentWindowDays(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return 30;
  return Math.min(365, Math.max(1, n));
}

// Normalize a subscription's amount to its monthly cost. Mirrors the UI's math
// in public/js/subscriptions.js exactly (monthly ×1, yearly ÷12, weekly ×4.33;
// unknown cycles contribute 0).
function subscriptionMonthlyAmount(amount, billingCycle) {
  const amt = Math.abs(amount);
  if (billingCycle === 'monthly') return amt;
  if (billingCycle === 'yearly')  return amt / 12;
  if (billingCycle === 'weekly')  return amt * 4.33;
  return 0;
}

const AGENT_TOPICS = new Set(['overview', 'categories', 'monthly', 'subscriptions', 'biggest']);

app.get('/api/agent/summary', async (req, res) => {
  const state = agentTokenState(req);
  if (state === 'disabled') return res.status(503).json({ error: 'agent endpoint disabled (AGENT_TOKEN unset)' });
  if (state !== 'ok') return res.status(401).json({ error: 'unauthorized' });

  const topic = String(req.query.topic || '');
  if (!AGENT_TOPICS.has(topic)) {
    return res.status(400).json({ error: `unknown topic (expected one of: ${[...AGENT_TOPICS].join(', ')})` });
  }
  const days = clampAgentWindowDays(req.query.window);

  try {
    const rdb = getReadonlyDb();
    // Same date convention as /api/digest: dates are 'YYYY-MM-DD' strings, so
    // left(date, 10) drops any time component before the string comparison.
    // `days` is a server-clamped integer (never user text), so inlining is safe.
    const cur  = `left(date, 10) > sl_date('-${days} days') AND left(date, 10) <= sl_date()`;
    const prev = `left(date, 10) > sl_date('-${2 * days} days') AND left(date, 10) <= sl_date('-${days} days')`;
    const body = { topic, window: days, generatedAt: new Date().toISOString() };

    if (topic === 'overview') {
      const totals = await rdb.prepare(`
        SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) END), 0) AS spent,
               COALESCE(SUM(CASE WHEN amount > 0 THEN amount     END), 0) AS income,
               COUNT(*) AS "txCount"
        FROM transactions WHERE ${cur}
      `).get();
      const spentPrev = (await rdb.prepare(
        `SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM transactions WHERE amount < 0 AND ${prev}`
      ).get()).total;
      const spent = totals.spent, income = totals.income, net = income - spent;
      Object.assign(body, {
        spent, income, net,
        txCount: totals.txCount,
        savingsRate: income > 0 ? (net / income) * 100 : null,
        spentPrev,
        spentDeltaPct: spentPrev > 0 ? ((spent - spentPrev) / spentPrev) * 100 : null,
        byPerson: await splitByPerson(rdb, cur, [])
      });
    } else if (topic === 'categories') {
      const totalSpent = (await rdb.prepare(
        `SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM transactions WHERE amount < 0 AND ${cur}`
      ).get()).total;
      body.categories = (await rdb.prepare(`
        SELECT COALESCE(category, 'Uncategorized') AS category,
               SUM(ABS(amount)) AS spent,
               COUNT(*) AS "txCount"
        FROM transactions WHERE amount < 0 AND ${cur}
        GROUP BY category ORDER BY spent DESC LIMIT 12
      `).all()).map(c => ({
        category: c.category,
        spent: c.spent,
        pct: totalSpent > 0 ? (c.spent / totalSpent) * 100 : 0,
        txCount: c.txCount
      }));
    } else if (topic === 'monthly') {
      // Window (days) → whole calendar months, min 3 max 12, current month included.
      const months = Math.min(12, Math.max(3, Math.round(days / 30)));
      body.months = (await rdb.prepare(`
        SELECT left(date, 7) AS month,
               COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) END), 0) AS spent,
               COALESCE(SUM(CASE WHEN amount > 0 THEN amount     END), 0) AS income
        FROM transactions
        WHERE left(date, 10) >= sl_date('start of month', '-${months - 1} months')
          AND left(date, 10) <= sl_date()
        GROUP BY month ORDER BY month
      `).all()).map(m => ({ month: m.month, spent: m.spent, income: m.income, net: m.income - m.spent }));
    } else if (topic === 'subscriptions') {
      const subs = await rdb.prepare(`
        SELECT name, amount, billing_cycle, next_due_date
        FROM subscriptions WHERE active = 1
        ORDER BY lower(name)
      `).all();
      body.subscriptions = subs.map(s => ({
        name: s.name,
        amount: Math.abs(s.amount),
        frequency: s.billing_cycle,
        nextDue: s.next_due_date || null
      }));
      body.monthlyTotal = subs.reduce((a, s) => a + subscriptionMonthlyAmount(s.amount, s.billing_cycle), 0);
    } else if (topic === 'biggest') {
      body.expenses = (await rdb.prepare(`
        SELECT ABS(amount) AS amount, COALESCE(category, 'Uncategorized') AS category, date, payee,
               needs_review
        FROM transactions WHERE amount < 0 AND ${cur}
        ORDER BY ABS(amount) DESC LIMIT 8
      `).all()).map(e => ({
        amount: e.amount,
        category: e.category,
        date: e.date,
        // The one allowed description fragment: the merchant name, truncated.
        // An unconfirmed receipt-AI row is still text a stranger printed on a
        // receipt — it reaches Foxy's planner only after the user confirms it.
        merchant: e.needs_review ? '(unreviewed receipt)' : String(e.payee || '').slice(0, 40)
      }));
    }

    res.json(body);
  } catch (err) {
    console.error('agent summary endpoint failed:', err);
    res.status(500).json({ error: 'agent summary query failed' });
  }
});

// ─── AUTH (Authentik OIDC) ─────────────────────────────────────────────────────

// Lazily discover the Authentik issuer and build the OIDC client on first use,
// so a missing/unreachable IdP doesn't block server boot. Use the SAME external
// (host-IP) issuer URL the browser hits, so the `iss` claim validates.
let _oidcClient = null;
async function getOidcClient() {
  if (_oidcClient) return _oidcClient;
  const issuer = await Issuer.discover(process.env.OIDC_ISSUER);
  _oidcClient = new issuer.Client({
    client_id: process.env.OIDC_CLIENT_ID,
    client_secret: process.env.OIDC_CLIENT_SECRET,
    // redirect_uri is supplied per-request (see redirectUriFor); this default is
    // only a fallback for tooling that reads client metadata.
    redirect_uris: [process.env.OIDC_REDIRECT_URI].filter(Boolean),
    response_types: ['code']
  });
  return _oidcClient;
}

// Build the external base URL the *current* request arrived on, honouring the
// Tailscale proxy's forwarded headers. This is what lets one app instance serve
// both the LAN origin (http://<ip>:<port>) and the Tailscale origin
// (https://<name>.ts.net) without the OIDC flow snapping back to a single host.
function externalBase(req) {
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  let host    = (req.get('x-forwarded-host')  || req.get('host') || '').split(',')[0].trim();
  // Tailscale serve on a non-default port passes the hostname in X-Forwarded-Host
  // but the port separately in X-Forwarded-Port. Without restoring it, the origin
  // (and thus the OIDC redirect_uri) loses the :port and stops matching what the
  // browser actually used — e.g. the front door on :3090. Only append a non-default
  // port, and only when the host doesn't already carry one.
  if (host && !host.includes(':')) {
    const port = (req.get('x-forwarded-port') || '').split(',')[0].trim();
    const isDefault = (proto === 'https' && port === '443') || (proto === 'http' && port === '80');
    if (port && !isDefault) host = `${host}:${port}`;
  }
  return `${proto}://${host}`;
}
// The OIDC redirect_uri for this request's origin. Falls back to the static env
// value if, somehow, no Host header is present. Every origin's
// `${base}/auth/callback` must be registered on the Authentik provider.
function redirectUriFor(req) {
  try { return `${externalBase(req)}/auth/callback`; }
  catch { return process.env.OIDC_REDIRECT_URI; }
}

// When a request arrives through the Tailscale proxy (x-forwarded-proto=https),
// the browser is off-LAN and cannot reach the LAN Authentik host that openid-client
// discovered. Swap ONLY the origin of a BROWSER-FACING Authentik URL — the
// authorization endpoint at login AND the end-session endpoint at logout — to the
// public (Tailscale) origin in OIDC_PUBLIC_BASE so the user-agent can reach it.
// Back-channel calls (discovery, token, jwks) keep using the LAN OIDC_ISSUER, which
// the container reaches directly — so the `iss` claim still validates. LAN/direct
// (http) requests keep the discovered URL untouched.
function publicAuthOrigin(req, url) {
  const pub = process.env.OIDC_PUBLIC_BASE;
  if (!pub) return url;
  const fwdProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
  if (fwdProto !== 'https') return url;
  const out = new URL(url);
  const base = new URL(pub);
  out.protocol = base.protocol;
  out.host = base.host;   // swap origin; keep the path (/authorize, /end-session) + query
  return out.toString();
}

// users.username is UNIQUE, but the real OIDC identity is oidc_sub — the handle is
// just a label. Return `desired` if no OTHER row holds it, else suffix it so a
// clash with a different account never aborts the whole login. excludeId is the
// row we're about to write (it may legitimately already own the name).
async function freeUsername(desired, excludeId = null) {
  const clash = db.prepare(
    'SELECT 1 FROM users WHERE username = ? AND (?::integer IS NULL OR id != ?)'
  );
  const base = desired || 'user';
  let candidate = base, n = 1;
  while (await clash.get(candidate, excludeId, excludeId)) candidate = `${base}-${++n}`;
  return candidate;
}

// ─── ROLES (Authentik group → app role) ───────────────────────────────────────
// Three roles, highest privilege wins: admin > member > viewer.
//   • admin  — everything (config + destructive ops).
//   • member — everyday writes (log/edit transactions, mark bills & subs paid,
//              contribute to goals, import CSV, OCR receipts). NOT config/destroy.
//   • viewer — read-only (plus the read-only "Ask" NL query and own profile).
// The role is driven by Authentik group membership delivered in the OIDC `groups`
// claim, so changing a user's group in Authentik propagates on their next login.
// The OIDC scope must therefore request `groups` (see OIDC_SCOPE) AND the Authentik
// provider needs a scope mapping that emits the user's groups (see README).
const { APP_ROLES, canAccess, roleFromGroups } = require('./db/rbac');
const OIDC_GROUP_MAP = {
  admin:  (process.env.OIDC_ADMIN_GROUP  || 'finance-admins'),
  member: (process.env.OIDC_MEMBER_GROUP || 'finance-members'),
  viewer: (process.env.OIDC_VIEWER_GROUP || 'finance-viewers'),
  // Role for an authenticated user who matches none of the groups above. Defaults
  // to least privilege (viewer) — a user must be explicitly granted member/admin.
  fallback: APP_ROLES.has(String(process.env.OIDC_DEFAULT_ROLE || '').toLowerCase())
    ? String(process.env.OIDC_DEFAULT_ROLE).toLowerCase()
    : 'viewer',
};

// Map an Authentik identity to a local users row. Order: (1) match an existing
// row by oidc_sub, else (2) create a new row. (oidc_sub is the stable Authentik
// identity; every row is provisioned through this path, so there are no unlinked
// legacy rows to adopt.)
//
// Role: when the `groups` claim is PRESENT, the role is derived from it on every
// login (Authentik is the source of truth). When it is ABSENT — Authentik hasn't
// been wired up with a groups mapping yet — we DON'T touch roles: existing users
// keep their stored role and a brand-new install bootstraps the first user to
// admin, everyone after to member. This keeps deploying the feature from ever
// locking anyone out before the Authentik side is configured.
async function upsertOidcUser(claims) {
  const sub      = claims.sub;
  const email    = claims.email || null;
  const username = String(claims.preferred_username || claims.email || sub).trim();
  const display  = claims.name || null;
  const hasGroups    = Array.isArray(claims.groups);
  const derivedRole  = hasGroups ? roleFromGroups(claims.groups, OIDC_GROUP_MAP) : null;

  const bySub = await db.prepare('SELECT * FROM users WHERE oidc_sub = ?').get(sub);
  if (bySub) {
    const name = await freeUsername(username, bySub.id);
    const role = derivedRole || bySub.role;   // reflect Authentik when groups present
    await db.prepare('UPDATE users SET username = ?, email = COALESCE(?, email), role = ? WHERE id = ?')
      .run(name, email, role, bySub.id);
    return { id: bySub.id, username: name, role };
  }

  let role;
  if (derivedRole) {
    role = derivedRole;
  } else {
    const userCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM users').get()).cnt;
    // No groups claim: the first user still bootstraps as admin, but everyone
    // after falls to the least-privilege default (OIDC_GROUP_MAP.fallback — viewer
    // unless OIDC_DEFAULT_ROLE overrides) rather than the write-capable 'member'.
    // A user must be explicitly granted member/admin via an Authentik group.
    role = userCount === 0 ? 'admin' : OIDC_GROUP_MAP.fallback;
  }
  const name = await freeUsername(username);
  const result = await db.prepare(
    "INSERT INTO users (username, role, email, oidc_sub, display_name) VALUES (?, ?, ?, ?, ?)"
  ).run(name, role, email, sub, display);
  return { id: result.lastInsertRowid, username: name, role };
}

function requireAuth(req, res, next) {
  const PUBLIC = new Set(['/auth/login', '/auth/callback']);
  if (PUBLIC.has(req.path)) return next();
  if (req.session?.user) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  res.redirect('/auth/login');
}

// Kick off the OIDC login: PKCE + state + nonce stored in the session, then
// redirect to Authentik's authorization endpoint.
app.get('/auth/login', async (req, res, next) => {
  try {
    if (req.session?.user) return res.redirect('/');
    const client = await getOidcClient();
    const code_verifier  = generators.codeVerifier();
    const code_challenge = generators.codeChallenge(code_verifier);
    const state = generators.state();
    const nonce = generators.nonce();
    // Pin the callback to THIS request's origin and remember it for the callback
    // step (openid-client requires the same redirect_uri at both ends).
    const redirect_uri = redirectUriFor(req);
    req.session.oidc = { code_verifier, state, nonce, redirect_uri };
    res.redirect(publicAuthOrigin(req, client.authorizationUrl({
      redirect_uri,
      // The `groups` claim (→ app role, see roleFromGroups) is emitted by
      // Authentik's DEFAULT `profile` scope mapping, so requesting `profile` is
      // enough — no dedicated `groups` scope mapping needed. If your IdP only
      // exposes groups under a separate scope, add it via OIDC_SCOPE. A missing
      // groups claim degrades gracefully (see upsertOidcUser).
      scope: process.env.OIDC_SCOPE || 'openid profile email',
      code_challenge,
      code_challenge_method: 'S256',
      state,
      nonce
    })));
  } catch (err) {
    console.error('[oidc] login error:', err.message);
    next(err);
  }
});

// OIDC redirect target: validate code/state/nonce, provision the user, open the
// app session.
app.get('/auth/callback', async (req, res, next) => {
  try {
    const saved = req.session.oidc;
    if (!saved) return res.redirect('/auth/login');
    const client = await getOidcClient();
    const params = client.callbackParams(req);
    const tokenSet = await client.callback(saved.redirect_uri || process.env.OIDC_REDIRECT_URI, params, {
      code_verifier: saved.code_verifier,
      state: saved.state,
      nonce: saved.nonce
    });
    delete req.session.oidc;
    const user = await upsertOidcUser(tokenSet.claims());
    try { await ensurePersonForUser(user.id); } catch (e) { console.error('[people] ensure on login failed:', e.message); }
    req.session.id_token = tokenSet.id_token;   // for RP-initiated logout
    req.session.user = { id: user.id, username: user.username, role: user.role };
    res.redirect('/');
  } catch (err) {
    console.error('[oidc] callback error:', err.message);
    next(err);
  }
});

// Clear the local session, then (if configured) bounce through Authentik's
// end-session endpoint so the IdP session is cleared too.
app.get('/auth/logout', (req, res) => {
  const idToken = req.session.id_token;
  // Capture the origin before the session is destroyed so we return to the same
  // host (LAN vs Tailscale) the user logged out from.
  const postLogout = `${externalBase(req)}/auth/login`;
  // OIDC_POST_LOGOUT_REDIRECT_URI is now just an on/off flag for RP-initiated
  // logout (clearing the Authentik SSO session too); the target is origin-derived.
  const rpLogout = !!process.env.OIDC_POST_LOGOUT_REDIRECT_URI;
  req.session.destroy(async () => {
    try {
      if (rpLogout && idToken) {
        const client = await getOidcClient();
        if (client.issuer.metadata.end_session_endpoint) {
          // Swap the end-session origin to the public (Tailscale) Authentik host
          // when off-LAN — otherwise the browser is redirected to the LAN-only
          // end_session_endpoint it can't reach and logout fails over Tailscale.
          return res.redirect(publicAuthOrigin(req, client.endSessionUrl({
            id_token_hint: idToken,
            post_logout_redirect_uri: postLogout
          })));
        }
      }
    } catch (err) {
      console.error('[oidc] logout error:', err.message);
    }
    res.redirect('/auth/login');
  });
});

// ─── EVERYTHING BELOW REQUIRES A VALID AUTHENTIK SESSION ───────────────────────
// The only routes reachable unauthenticated are /health and the three /auth/*
// OIDC routes above. This gate covers all data/API endpoints, static assets, and
// receipts — there is no way into the app without completing the Authentik flow.
app.use(requireAuth);

// ─── AUTHORIZATION (role gate) ─────────────────────────────────────────────────
// requireAuth proves WHO you are; this proves WHAT you may do. The whole policy
// lives in db/rbac.js (default-deny on writes); here we just feed it the request.
function authorize(req, res, next) {
  const role = req.session?.user?.role || 'viewer';
  if (canAccess(role, req.method, req.path)) return next();
  return res.status(403).json({ error: `Forbidden: your role (${role}) cannot perform this action` });
}
app.use(authorize);

app.get('/api/auth/me', async (req, res) => {
  if (!req.session?.user) return res.json({ username: null, role: null, display_name: null });
  const user = await db.prepare('SELECT username, role, display_name FROM users WHERE id = ?').get(req.session.user.id);
  const person = await db.prepare('SELECT id, name FROM people WHERE user_id = ? AND active = 1').get(req.session.user.id);
  res.json({
    username: user?.username || null,
    role: user?.role || null,
    display_name: user?.display_name || null,
    person_id: person?.id || null,
    person_name: person?.name || null
  });
});

// ─── PUSH NOTIFICATIONS ───────────────────────────────────────────────────────

app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidPublic });
});

app.post('/api/push/subscribe', async (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ error: 'Invalid subscription payload' });
  }
  await db.prepare(`
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      p256dh = excluded.p256dh,
      auth = excluded.auth,
      last_seen = sl_datetime()
  `).run(req.session.user.id, endpoint, keys.p256dh, keys.auth, req.headers['user-agent'] || null);
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', async (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
  await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  res.json({ ok: true });
});

app.get('/api/push/status', async (req, res) => {
  if (!req.session?.user) return res.json({ count: 0 });
  const row = await db.prepare('SELECT COUNT(*) as cnt FROM push_subscriptions WHERE user_id = ?').get(req.session.user.id);
  res.json({ count: row.cnt });
});

// Manual trigger for testing — sends a "ping" notification to all subscribers.
app.post('/api/push/test', async (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
  const result = await sendPushToAll({
    title: '🔔 Test Notification',
    body: 'Web Push is working. You\'ll get these for bills, insights, and alerts.',
    tag: 'test',
    data: { route: '#/dashboard' }
  });
  res.json(result);
});

app.post('/auth/profile', async (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
  const name = String(req.body.display_name || '').trim();
  if (name.length > 60) return res.status(400).json({ error: 'Display name too long (max 60 chars)' });
  await db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name || null, req.session.user.id);
  res.json({ ok: true, display_name: name || null });
});

// Static files (auth-gated — requireAuth is applied above)
app.use(express.static(path.join(__dirname, 'public')));

// Serve receipt images (auth-gated)
app.use('/receipts', express.static(path.join(__dirname, 'uploads', 'receipts')));

// ─── TRANSACTIONS ─────────────────────────────────────────────────────────────

// Build a dynamic push payload for a freshly-inserted transaction. Picks the
// most signal-rich context line (budget %, payee deviation, day running total,
// or MTD net for income) so the lock-screen tells you something useful without
// needing to open the app. Wrapped in try/catch so any enrichment failure
// degrades to the simple static body rather than blocking the tx response.
async function buildTxNotification(row, actorName) {
  const signedAmt = row.amount < 0
    ? `-$${Math.abs(row.amount).toFixed(2)}`
    : `+$${row.amount.toFixed(2)}`;
  const baseLine = `${row.payee} · ${signedAmt}${row.category ? ` · ${row.category}` : ''}`;
  const isIncome = row.amount > 0;
  const titleEmoji = isIncome ? '💰' : '💸';
  const titleVerb  = isIncome ? 'logged income' : 'added a transaction';
  const fallback = {
    title: `${titleEmoji} ${actorName} ${titleVerb}`,
    body: baseLine,
    tag: `tx-added-${row.id}`,
    data: { route: '#/transactions', txId: row.id }
  };

  try {
    const monthKey = row.date.slice(0, 7);
    const monthLabel = new Date(row.date + 'T00:00:00').toLocaleString('en-US', { month: 'short' });
    let contextLine = null;

    if (isIncome) {
      const mtd = await db.prepare(
        "SELECT COALESCE(SUM(amount), 0) AS net FROM transactions WHERE left(date, 7) = ?"
      ).get(monthKey);
      const net = mtd.net;
      const sign = net >= 0 ? '+' : '-';
      contextLine = `${monthLabel} net so far: ${sign}$${Math.abs(net).toFixed(2)}`;
    } else if (row.category) {
      const budget = await db.prepare(
        'SELECT amount FROM budgets WHERE category = ?'
      ).get(row.category);
      if (budget) {
        const spent = await db.prepare(
          "SELECT COALESCE(SUM(ABS(amount)), 0) AS out FROM transactions WHERE lower(category) = lower(?) AND amount < 0 AND left(date, 7) = ?"
        ).get(row.category, monthKey);
        const pct = (spent.out / budget.amount) * 100;
        contextLine = `${row.category}: ${pct.toFixed(0)}% of ${monthLabel} ($${spent.out.toFixed(0)} of $${budget.amount.toFixed(0)})`;
      }
    }

    if (!contextLine && !isIncome) {
      const payeeStats = await db.prepare(
        "SELECT COUNT(*) AS cnt, AVG(ABS(amount)) AS avg FROM transactions WHERE lower(payee) = lower(?) AND amount < 0 AND id != ? AND date >= sl_date('-180 days')"
      ).get(row.payee, row.id);
      if (payeeStats && payeeStats.cnt >= 3 && payeeStats.avg > 0) {
        const thisAmt = Math.abs(row.amount);
        const deltaPct = ((thisAmt - payeeStats.avg) / payeeStats.avg) * 100;
        const sign = deltaPct >= 0 ? '+' : '';
        contextLine = `Avg at ${row.payee}: $${payeeStats.avg.toFixed(0)} (this ${sign}${deltaPct.toFixed(0)}%)`;
      }
    }

    if (!contextLine && !isIncome) {
      const today = await db.prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(ABS(amount)), 0) AS out FROM transactions WHERE date = ? AND amount < 0"
      ).get(row.date);
      if (today.cnt > 1) {
        contextLine = `Today: -$${today.out.toFixed(2)} across ${today.cnt} txns`;
      }
    }

    return {
      ...fallback,
      body: contextLine ? `${baseLine}\n${contextLine}` : baseLine
    };
  } catch (err) {
    console.error('[push] buildTxNotification failed, using fallback:', err.message);
    return fallback;
  }
}

app.get('/api/transactions', async (req, res) => {
  const { month, year, date, payee, category, search, type, limit = 200, offset = 0 } = req.query;

  // Build WHERE clause once, reuse for SELECT and COUNT
  const conditions = [];
  const whereParams = [];
  if (date)     { conditions.push("date = ?");                   whereParams.push(date); }
  if (month)    { conditions.push("left(date, 7) = ?"); whereParams.push(month); }
  if (year)     { conditions.push("left(date, 4) = ?");    whereParams.push(year);  }
  if (payee)    { conditions.push("lower(payee) LIKE ?");          whereParams.push(`%${payee.toLowerCase()}%`); }
  if (category) { conditions.push("lower(category) LIKE ?");       whereParams.push(`%${category.toLowerCase()}%`); }
  if (type === 'income')  conditions.push('amount > 0');
  if (type === 'expense') conditions.push('amount < 0');
  const pf = await reqPersonFilter(req);
  if (pf) { conditions.push(pf.sql); whereParams.push(...pf.params); }
  if (search)   {
    conditions.push("(lower(payee) LIKE ? OR lower(notes) LIKE ? OR lower(category) LIKE ?)");
    const s = `%${search.toLowerCase()}%`;
    whereParams.push(s, s, s);
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';

  const rows = await db.prepare(
    'SELECT * FROM transactions' + where + ' ORDER BY date DESC, id DESC LIMIT ? OFFSET ?'
  ).all(...whereParams, parseInt(limit), parseInt(offset));
  const total = await db.prepare('SELECT COUNT(*) as cnt FROM transactions' + where).get(...whereParams);

  res.json({ rows, total: total.cnt });
});

app.post('/api/transactions', async (req, res) => {
  const { date, payee, category, amount, notes } = req.body;
  if (!date || !payee || amount === undefined) {
    return res.status(400).json({ error: 'date, payee, and amount are required' });
  }
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  const amt = parseFloat(amount);
  // Snap to the spelling already on file so "amazon" joins "Amazon".
  const cleanPayee = await resolvePayee(db, payee);
  const resolved = await applyRules({ payee: cleanPayee, amount: amt, notes, category });
  // Whose is it: what the form said, else a set_person rule, else whoever logged it.
  const personId = who.given ? who.id
    : resolved.person_id !== undefined ? resolved.person_id : await mePersonId(req);
  const result = await db.prepare(
    'INSERT INTO transactions (date, payee, category, amount, notes, person_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(date, cleanPayee, resolved.category, amt, notes || null, personId);
  const row = await db.prepare('SELECT * FROM transactions WHERE id = ?').get(result.lastInsertRowid);

  // Notify other devices in the household (excluding the originator).
  // Routed through a Temporal workflow so every push attempt is visible in
  // the Temporal UI (workflow type: sendPushWorkflow). Falls back to a
  // direct call if Temporal isn't reachable.
  const myEndpoint = req.get('X-Push-Endpoint') || null;
  const me = req.session?.user;
  const actor = me ? (await db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(me.id) || {}) : {};
  const actorName = (actor.display_name || actor.username || 'Someone');
  const pushPayload = await buildTxNotification(row, actorName);

  let temporalClient = null;
  try { temporalClient = require('./temporal/worker').getClient(); } catch (_) {}

  if (temporalClient) {
    temporalClient.workflow.start('sendPushWorkflow', {
      args: [{ excludeEndpoint: myEndpoint, payload: pushPayload }],
      taskQueue: 'finance-tq',
      workflowId: `push-tx-${row.id}-${Date.now()}`
    })
      .then(handle => console.log(`[push] tx-added id=${row.id} workflow=${handle.workflowId}`))
      .catch(err => {
        console.error('[push] tx-added workflow start failed:', err.message);
        // Fall back to direct push so user still gets notified
        sendPushExcept(myEndpoint, pushPayload).catch(e2 => console.error('[push] fallback failed:', e2));
      });
  } else {
    console.log(`[push] tx-added id=${row.id} (direct — temporal unavailable)`);
    sendPushExcept(myEndpoint, pushPayload)
      .then(r => console.log(`[push] tx-added id=${row.id} direct sent=${r.sent} failed=${r.failed}`))
      .catch(err => console.error('[push] tx-added direct failed:', err));
  }

  res.json(row);
});

app.put('/api/transactions/:id', async (req, res) => {
  const { date, payee, category, amount, notes } = req.body;
  const existing = await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });

  await db.prepare(`
    UPDATE transactions SET
      date = ?, payee = ?, category = ?, amount = ?, notes = ?, person_id = ?,
      updated_at = sl_datetime()
    WHERE id = ?
  `).run(
    date ?? existing.date,
    payee !== undefined ? normalizePayee(payee) : existing.payee,
    category !== undefined ? category : existing.category,
    amount !== undefined ? parseFloat(amount) : existing.amount,
    notes !== undefined ? notes : existing.notes,
    who.given ? who.id : existing.person_id,
    req.params.id
  );
  // An edit is the one place a human deliberately re-spells a payee, so let the
  // merge decide: a better spelling propagates to the whole merchant, a worse
  // one gets snapped back to the spelling already in use.
  if (payee !== undefined) await mergeLikePayees(db);
  res.json(await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id));
});

app.delete('/api/transactions/:id', async (req, res) => {
  const tx = await db.prepare('SELECT receipt_path FROM transactions WHERE id = ?').get(req.params.id);
  if (!tx) return res.status(404).json({ error: 'Not found' });
  if (tx.receipt_path) {
    fs.unlink(path.join(__dirname, 'uploads', 'receipts', tx.receipt_path), () => {});
  }
  await db.prepare('DELETE FROM transactions WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Clear the needs_review flag on an AI-extracted transaction (one-tap "confirm").
app.post('/api/transactions/:id/confirm', async (req, res) => {
  const tx = await db.prepare('SELECT id FROM transactions WHERE id = ?').get(req.params.id);
  if (!tx) return res.status(404).json({ error: 'Not found' });
  await db.prepare("UPDATE transactions SET needs_review = 0, updated_at = sl_datetime() WHERE id = ?").run(req.params.id);
  res.json(await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id));
});

app.get('/api/transactions/summary', async (req, res) => {
  const { month } = req.query;
  const conds = [], params = [];
  if (month) { conds.push("left(date, 7) = ?"); params.push(month); }
  const base = conds.join(' AND ') || 'TRUE';
  const pf = await reqPersonFilter(req);
  const where = 'WHERE ' + base + (pf ? ` AND ${pf.sql}` : '');

  const row = await db.prepare(`
    SELECT
      SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) as income,
      SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END) as expenses,
      SUM(amount) as net
    FROM transactions ${where}
  `).get(...params, ...(pf ? pf.params : []));

  res.json({
    income: row.income || 0,
    expenses: row.expenses || 0,
    net: row.net || 0,
    // Always the whole household's split, so a filtered view can still show
    // where it sits among everyone.
    by_person: await splitByPerson(db, base, params)
  });
});

app.get('/api/transactions/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

// ─── RECEIPTS ─────────────────────────────────────────────────────────────────

app.post('/api/transactions/:id/receipt', receiptUpload.single('receipt'), async (req, res) => {
  const tx = await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id);
  if (!tx) return res.status(404).json({ error: 'Not found' });
  if (!req.file) return res.status(400).json({ error: 'No valid file uploaded (jpg/png/webp/pdf, max 10 MB)' });

  // Remove old receipt file if one existed
  if (tx.receipt_path) {
    fs.unlink(path.join(__dirname, 'uploads', 'receipts', tx.receipt_path), () => {});
  }

  await db.prepare('UPDATE transactions SET receipt_path = ? WHERE id = ?').run(req.file.filename, req.params.id);
  res.json({ receipt_path: req.file.filename });
});

app.delete('/api/transactions/:id/receipt', async (req, res) => {
  const tx = await db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id);
  if (!tx) return res.status(404).json({ error: 'Not found' });
  if (tx.receipt_path) {
    fs.unlink(path.join(__dirname, 'uploads', 'receipts', tx.receipt_path), () => {});
    await db.prepare('UPDATE transactions SET receipt_path = NULL WHERE id = ?').run(req.params.id);
  }
  res.json({ ok: true });
});

// ─── RECEIPT OCR (Tesseract.js — local, no cloud, no LLM) ─────────────────────
// Lazily-warmed worker so the first request pays the ~10s init cost but
// every subsequent call is fast.
let __ocrWorker = null;
let __ocrWorkerPromise = null;
async function getOcrWorker() {
  if (__ocrWorker) return __ocrWorker;
  if (!__ocrWorkerPromise) {
    __ocrWorkerPromise = createWorker('eng').then(w => { __ocrWorker = w; return w; });
  }
  return __ocrWorkerPromise;
}

// Extract a payee and amount from raw OCR text via simple heuristics.
function parseReceiptText(text) {
  if (!text) return { payee: null, amount: null };
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

  // Payee: first non-noisy line in the top of the receipt
  let payee = null;
  for (const line of lines.slice(0, 8)) {
    if (/^\d+[\d\s\-()]+$/.test(line))    continue;   // phone numbers
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(line)) continue;   // dates
    if (line.length < 3 || line.length > 60) continue;
    const cleaned = line.replace(/\s+/g, ' ').replace(/[^a-zA-Z0-9 &'.\-]/g, '').trim();
    if (cleaned.length >= 3 && /[a-zA-Z]/.test(cleaned)) {
      payee = cleaned.slice(0, 40);
      break;
    }
  }

  // Amount: prefer explicit TOTAL/BALANCE/AMOUNT DUE lines
  let amount = null;
  const patterns = [
    /(?:GRAND\s+)?TOTAL[\s:]*\$?\s*(\d+\.\d{2})\b/im,
    /(?:BALANCE\s+DUE|AMOUNT\s+DUE|AMT\s+DUE)[\s:]*\$?\s*(\d+\.\d{2})\b/im,
    /(?:PAYMENT|CHARGED)[\s:]*\$?\s*(\d+\.\d{2})\b/im
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) { amount = parseFloat(m[1]); break; }
  }
  // Fallback: largest reasonable dollar amount on the receipt
  if (!amount) {
    const candidates = (text.match(/\$?\s*\d+\.\d{2}/g) || [])
      .map(s => parseFloat(s.replace(/[$,\s]/g, '')))
      .filter(n => !isNaN(n) && n > 0 && n < 100000);
    if (candidates.length) amount = Math.max(...candidates);
  }
  return { payee, amount };
}

const ocrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype))
});

app.post('/api/receipts/ocr', ocrUpload.single('receipt'), async (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.file)          return res.status(400).json({ error: 'Send an image as multipart field "receipt"' });
  try {
    const worker = await getOcrWorker();
    const { data } = await worker.recognize(req.file.buffer);
    const { payee, amount } = parseReceiptText(data?.text || '');
    res.json({ payee, amount, confidence: Math.round(data?.confidence || 0) });
  } catch (err) {
    console.error('[ocr] failed:', err);
    res.status(500).json({ error: 'OCR failed: ' + (err.message || 'unknown') });
  }
});

// Shared OCR helper — used inline above and injected into the Temporal worker
// so the receipt-ingest activity can fall back to OCR text when the local
// model isn't vision-capable. Returns the raw recognised text.
async function ocrReceiptText(buffer) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(buffer);
  return data?.text || '';
}

// ─── RECEIPT AI INGEST (local LLM via Temporal) ───────────────────────────────
// Fire-and-forget: store the image, start a durable workflow that reads it with
// the local model, creates a needs_review transaction, and pushes when done.
const ingestStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads', 'receipts');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `receipt-ai-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});
const ingestUpload = multer({
  storage: ingestStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp'];
    cb(null, allowed.includes(path.extname(file.originalname).toLowerCase()));
  }
});

app.post('/api/receipts/ingest', ingestUpload.single('receipt'), async (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.file) return res.status(400).json({ error: 'Send an image as multipart field "receipt" (jpg/png/webp, max 10 MB)' });

  let temporalClient = null;
  try { temporalClient = require('./temporal/worker').getClient(); } catch (_) {}
  if (!temporalClient) {
    fs.unlink(req.file.path, () => {});   // can't process async — don't orphan the file
    return res.status(503).json({ error: 'Receipt AI is unavailable (Temporal worker not running).' });
  }

  const myEndpoint = req.get('X-Push-Endpoint') || null;
  const actor = await db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(req.session.user.id) || {};
  const actorName = actor.display_name || actor.username || 'Someone';

  temporalClient.workflow.start('receiptIngestWorkflow', {
    args: [{ receiptFile: req.file.filename, excludeEndpoint: myEndpoint, actorName, personId: await mePersonId(req) }],
    taskQueue: 'finance-tq',
    workflowId: `receipt-ingest-${req.file.filename}`
  })
    .then(h => console.log(`[receipt-ai] started workflow=${h.workflowId}`))
    .catch(err => {
      console.error('[receipt-ai] workflow start failed:', err.message);
      fs.unlink(req.file.path, () => {});
    });

  res.status(202).json({ status: 'processing', receipt_path: req.file.filename });
});

// ─── BUDGETS ──────────────────────────────────────────────────────────────────

app.get('/api/budgets', async (req, res) => {
  res.json(await db.prepare('SELECT * FROM budgets ORDER BY category').all());
});

// Budget status: each category's budget vs actual spending for a given month
app.get('/api/budgets/status', async (req, res) => {
  const month = req.query.month || new Date().toISOString().slice(0, 7);
  // ?person= narrows `spent` to one person's (or Shared) spending; the budget
  // itself stays household-wide. by_person always splits the whole category.
  const pf = await reqPersonFilter(req, 't.person_id');
  const rows = await db.prepare(`
    SELECT
      b.id, b.category, b.amount AS budget,
      COALESCE(SUM(ABS(t.amount)), 0) AS spent
    FROM budgets b
    LEFT JOIN transactions t
      ON lower(t.category) = lower(b.category)
      AND left(t.date, 7) = ?
      AND t.amount < 0
      ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY b.id
    ORDER BY b.category
  `).all(month, ...(pf ? pf.params : []));
  const split = await db.prepare(`
    SELECT b.id AS budget_id, t.person_id, SUM(ABS(t.amount)) AS spent
    FROM budgets b
    JOIN transactions t
      ON lower(t.category) = lower(b.category)
      AND left(t.date, 7) = ?
      AND t.amount < 0
    GROUP BY b.id, t.person_id
    ORDER BY b.id, t.person_id NULLS FIRST
  `).all(month);
  for (const r of rows) {
    r.by_person = split.filter(x => x.budget_id === r.id)
      .map(x => ({ person_id: x.person_id, spent: x.spent }));
  }
  res.json(rows);
});

app.post('/api/budgets', async (req, res) => {
  const { category, amount } = req.body;
  if (!category?.trim() || !amount || parseFloat(amount) <= 0) {
    return res.status(400).json({ error: 'category and a positive amount are required' });
  }
  await db.prepare(`
    INSERT INTO budgets (category, amount)
    VALUES (?, ?)
    ON CONFLICT(category) DO UPDATE SET amount = excluded.amount, updated_at = sl_datetime()
  `).run(category.trim(), parseFloat(amount));
  res.json(await db.prepare('SELECT * FROM budgets WHERE category = ?').get(category.trim()));
});

app.delete('/api/budgets/:id', async (req, res) => {
  const result = await db.prepare('DELETE FROM budgets WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// ─── SAVINGS GOALS ────────────────────────────────────────────────────────────
// Forward-looking savings targets. Household-shared (auth-gated above). Each
// goal tracks an amount saved toward a target, optionally by a target date.

app.get('/api/savings-goals', async (req, res) => {
  const { active } = req.query;
  let sql = 'SELECT * FROM savings_goals';
  const params = [];
  if (active !== undefined) {
    sql += ' WHERE active = ?';
    params.push(parseInt(active));
  }
  sql += ' ORDER BY active DESC, created_at DESC, id DESC';
  const goals = await db.prepare(sql).all(...params);
  res.json(await Promise.all(goals.map(g => withContributions(g))));
});

app.get('/api/savings-goals/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM savings_goals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(await withContributions(row));
});

app.post('/api/savings-goals', async (req, res) => {
  const { name, target_amount, saved_amount, target_date, notes } = req.body;
  if (!name?.trim() || target_amount === undefined || parseFloat(target_amount) <= 0) {
    return res.status(400).json({ error: 'name and a positive target_amount are required' });
  }
  const result = await db.prepare(`
    INSERT INTO savings_goals (name, target_amount, saved_amount, target_date, notes)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    name.trim(),
    parseFloat(target_amount),
    saved_amount !== undefined ? Math.max(0, parseFloat(saved_amount) || 0) : 0,
    target_date || null,
    notes || null
  );
  res.json(await db.prepare('SELECT * FROM savings_goals WHERE id = ?').get(result.lastInsertRowid));
});

app.put('/api/savings-goals/:id', async (req, res) => {
  const existing = await db.prepare('SELECT * FROM savings_goals WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const fields = ['name', 'target_amount', 'saved_amount', 'target_date', 'notes', 'active'];
  const updates = {};
  fields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (updates.target_amount !== undefined) {
    const t = parseFloat(updates.target_amount);
    if (!(t > 0)) return res.status(400).json({ error: 'target_amount must be positive' });
    updates.target_amount = t;
  }
  if (updates.saved_amount !== undefined) updates.saved_amount = Math.max(0, parseFloat(updates.saved_amount) || 0);
  if (updates.active !== undefined) updates.active = parseInt(updates.active) ? 1 : 0;

  if (Object.keys(updates).length === 0) return res.json(existing);
  const cols = Object.keys(updates);
  const setClauses = cols.map(k => `${k} = ?`).join(', ') + ", updated_at = sl_datetime()";
  await db.prepare(`UPDATE savings_goals SET ${setClauses} WHERE id = ?`).run(...cols.map(k => updates[k]), req.params.id);
  res.json(await db.prepare('SELECT * FROM savings_goals WHERE id = ?').get(req.params.id));
});

app.delete('/api/savings-goals/:id', async (req, res) => {
  const result = await db.prepare('DELETE FROM savings_goals WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Add a contribution toward a goal — increments saved_amount (never below 0,
// to allow corrections). Returns the updated goal plus a `reached` flag so the
// client can celebrate when a contribution tips the goal over its target.
app.post('/api/savings-goals/:id/contribute', async (req, res) => {
  const amount = parseFloat(req.body.amount);
  const exists = await db.prepare('SELECT 1 FROM savings_goals WHERE id = ?').get(req.params.id);
  if (!exists) return res.status(404).json({ error: 'Not found' });
  if (isNaN(amount) || amount === 0) return res.status(400).json({ error: 'a non-zero amount is required' });

  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  const personId = who.given ? who.id : await mePersonId(req);

  // FOR UPDATE: two contributions at the same moment queue up on the goal row
  // instead of both adding to the same old total (requests now interleave).
  const goal = await db.transaction(async () => {
    const g = await db.prepare('SELECT * FROM savings_goals WHERE id = ? FOR UPDATE').get(req.params.id);
    if (!g) return null;
    const newSaved = Math.max(0, g.saved_amount + amount);
    await db.prepare(
      "UPDATE savings_goals SET saved_amount = ?, updated_at = sl_datetime() WHERE id = ?"
    ).run(newSaved, g.id);
    // Log what actually moved (a withdrawal can't take the goal below zero).
    await db.prepare(
      'INSERT INTO savings_contributions (goal_id, person_id, amount, date) VALUES (?, ?, ?, ?)'
    ).run(g.id, personId, newSaved - g.saved_amount, new Date().toISOString().slice(0, 10));
    return g;
  })();
  if (!goal) return res.status(404).json({ error: 'Not found' });
  const wasReached = goal.saved_amount >= goal.target_amount;

  const updated = await withContributions(await db.prepare('SELECT * FROM savings_goals WHERE id = ?').get(goal.id));
  res.json({ goal: updated, reached: !wasReached && updated.saved_amount >= updated.target_amount });
});

// ─── CATEGORIES ───────────────────────────────────────────────────────────────

app.get('/api/categories', async (req, res) => {
  const rows = await db.prepare('SELECT name FROM categories ORDER BY name').all();
  res.json(rows.map(r => r.name));
});

app.post('/api/categories', async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Category name is required' });
  try {
    await db.prepare('INSERT INTO categories (name) VALUES (?)').run(name.trim());
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Category already exists' });
    throw e;
  }
});

app.delete('/api/categories/:name', async (req, res) => {
  await db.prepare('DELETE FROM categories WHERE name = ?').run(req.params.name);
  res.json({ ok: true });
});

app.get('/api/payees', async (req, res) => {
  // Group case-insensitively so a stray casing that slipped in between merges
  // can't show the same merchant twice in the datalist.
  const rows = await db.prepare(`
    SELECT MIN(payee) AS payee FROM transactions
    GROUP BY lower(payee)
    ORDER BY lower(payee)
  `).all();
  res.json(rows.map(r => r.payee));
});

// Suggest the most-used category for a given payee (last 12 months)
app.get('/api/payees/suggest-category', async (req, res) => {
  const payee = String(req.query.payee || '').trim();
  if (!payee) return res.json({ category: null, count: 0 });

  const row = await db.prepare(`
    SELECT category, COUNT(*) as cnt
    FROM transactions
    WHERE lower(payee) = lower(?)
      AND category IS NOT NULL
      AND category != ''
      AND date >= sl_date('-12 months')
    GROUP BY category
    ORDER BY cnt DESC, MAX(date) DESC
    LIMIT 1
  `).get(payee);

  res.json({ category: row?.category || null, count: row?.cnt || 0 });
});

// ─── PEOPLE (household members) ───────────────────────────────────────────────
// Who a transaction, subscription, bill or savings contribution belongs to.
// person_id = people.id, or NULL for "Shared" (the household as a whole). A
// person may be linked to a login (user_id) — then they're "me" when signed in
// and their new entries default to them. Validation lives in lib/people.js.
// Managing people is admin-only (db/rbac.js default-deny); every report takes
// ?person=<id>|shared|me and most also return a by_person split.

// The signed-in user's person id, or null.
async function mePersonId(req) {
  const uid = req.session?.user?.id;
  if (!uid) return null;
  return (await db.prepare('SELECT id FROM people WHERE user_id = ? AND active = 1').get(uid))?.id || null;
}

// Read a client-sent person_id for a row being written: { given:false } (keep
// default), { given:true, id } (id or null=Shared), or { error }.
async function resolveRowPerson(raw) {
  const p = parsePersonId(raw);
  if (p.error || !p.given || p.id === null) return p;
  if (!await db.prepare('SELECT 1 FROM people WHERE id = ?').get(p.id)) return { error: 'unknown person' };
  return p;
}

// ?person= on this request → { sql, params } on `col`, or null for everyone.
async function reqPersonFilter(req, col = 'person_id') {
  return personFilter(req.query.person, col, { meId: await mePersonId(req) });
}

// Income / spending / net per person (Shared = person_id NULL) over the
// transactions matching `where` (plain column names; may use `params`).
// `h` is the DB handle, so the token-gated endpoints can pass the read-only one.
async function splitByPerson(h, where, params = []) {
  return (await h.prepare(`
    SELECT t.person_id, p.name, p.color,
           COALESCE(SUM(CASE WHEN t.amount > 0 THEN t.amount END), 0)      AS income,
           COALESCE(SUM(CASE WHEN t.amount < 0 THEN ABS(t.amount) END), 0) AS expenses,
           COUNT(*) AS tx_count
    FROM (SELECT person_id, amount FROM transactions WHERE ${where}) t
    LEFT JOIN people p ON p.id = t.person_id
    GROUP BY t.person_id, p.name, p.color
    ORDER BY income DESC, expenses DESC
  `).all(...params)).map(r => ({
    person_id: r.person_id,
    name: r.person_id == null ? 'Shared' : (r.name || 'Removed person'),
    color: r.person_id == null ? SHARED_COLOR : (r.color || SHARED_COLOR),
    income: r.income,
    expenses: r.expenses,
    net: r.income - r.expenses,
    tx_count: r.tx_count,
  }));
}

// Add who saved what to a savings goal. `unattributed` is anything in
// saved_amount that no contribution explains (e.g. an admin edited the total).
async function withContributions(goal) {
  if (!goal) return goal;
  const by = (await db.prepare(`
    SELECT person_id, SUM(amount) AS amount FROM savings_contributions
    WHERE goal_id = ? GROUP BY person_id ORDER BY amount DESC
  `).all(goal.id)).filter(r => Math.abs(r.amount) >= 0.005);
  const tracked = by.reduce((a, r) => a + r.amount, 0);
  const rest = Math.round((goal.saved_amount - tracked) * 100) / 100;
  return { ...goal, by_person: by, unattributed: Math.abs(rest) >= 0.01 ? rest : 0 };
}

// A rule's action value must make sense for its action type.
async function validateRuleAction(type, value) {
  const v = String(value ?? '').trim();
  if (!v) return 'action value is required';
  if (type === 'set_person' && v !== 'shared' &&
      !await db.prepare('SELECT 1 FROM people WHERE id = ?').get(Number(v) || 0)) {
    return 'set_person needs a person id or "shared"';
  }
  return null;
}

// Give an admin/member login a person (link one with the same name, or create
// one). Viewers only look, so they don't get one. Returns the person id or null.
async function ensurePersonForUser(userId) {
  const u = await db.prepare('SELECT id, username, display_name, role FROM users WHERE id = ?').get(userId);
  if (!u || u.role === 'viewer') return null;
  const linked = await db.prepare('SELECT id FROM people WHERE user_id = ?').get(u.id);
  if (linked) return linked.id;
  const name = personNameForUser(u);
  if (!name) return null;
  // An unlinked person who is clearly them (exact name, or the only one with
  // their first name — e.g. "Priya" saved as an earner before she signed in).
  const free = matchPersonByName(name, await db.prepare('SELECT id, name FROM people WHERE user_id IS NULL').all());
  if (free) {
    await db.prepare('UPDATE people SET user_id = ?, active = 1 WHERE id = ?').run(u.id, free.id);
    return free.id;
  }
  return await createPerson(name, u.id);
}

async function createPerson(name, userId = null) {
  let n = name, i = 2;
  while (await db.prepare('SELECT 1 FROM people WHERE lower(name) = lower(?)').get(n)) n = `${name} ${i++}`;
  const used = (await db.prepare('SELECT color FROM people').all()).map(r => r.color);
  return (await db.prepare('INSERT INTO people (name, color, user_id) VALUES (?, ?, ?)')
    .run(n, nextColor(used), userId)).lastInsertRowid;
}

async function personRow(id) {
  return await db.prepare(`
    SELECT p.id, p.name, p.color, p.user_id, p.active, p.created_at,
           u.username, u.display_name AS user_display_name
    FROM people p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = ?
  `).get(id);
}

app.get('/api/people', async (req, res) => {
  const me = await mePersonId(req);
  const rows = await db.prepare(`
    SELECT p.id, p.name, p.color, p.user_id, p.active, p.created_at,
           u.username, u.display_name AS user_display_name
    FROM people p LEFT JOIN users u ON u.id = p.user_id
    ${req.query.all ? '' : 'WHERE p.active = 1'}
    ORDER BY p.active DESC, p.id
  `).all();
  // Usernames can be email addresses — only admins (who link logins) see them.
  const isAdmin = req.session?.user?.role === 'admin';
  res.json({
    people: rows.map(r => ({ ...r, username: isAdmin ? r.username : null, is_me: r.id === me })),
    shared: { id: null, name: 'Shared', color: SHARED_COLOR },
    me,
  });
});

// Logins an admin can link a person to (no emails — names and roles only).
app.get('/api/people/logins', async (req, res) => {
  if (req.session?.user?.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  res.json(await db.prepare(`
    SELECT u.id, u.username, u.display_name, u.role, p.id AS person_id
    FROM users u LEFT JOIN people p ON p.user_id = u.id ORDER BY u.id
  `).all());
});

// Per-person income/spending for a month (?month=YYYY-MM), a year (?year=YYYY)
// or all time; every active person is listed even with nothing logged.
app.get('/api/people/summary', async (req, res) => {
  const { month, year } = req.query;
  let where = 'TRUE', params = [];
  if (/^\d{4}-\d{2}$/.test(month || '')) { where = "left(date, 7) = ?"; params = [month]; }
  else if (/^\d{4}$/.test(year || '')) { where = "left(date, 4) = ?"; params = [year]; }
  const split = await splitByPerson(db, where, params);
  const people = await db.prepare('SELECT id, name, color FROM people WHERE active = 1 ORDER BY id').all();
  const zero = { income: 0, expenses: 0, net: 0, tx_count: 0 };
  const rows = [
    ...people.map(p => split.find(x => x.person_id === p.id) || { person_id: p.id, name: p.name, color: p.color, ...zero }),
    ...split.filter(x => x.person_id != null && !people.some(p => p.id === x.person_id)),
    split.find(x => x.person_id == null) || { person_id: null, name: 'Shared', color: SHARED_COLOR, ...zero },
  ];
  res.json(rows);
});

app.post('/api/people', async (req, res) => {
  const { value, error } = normalizePerson(req.body);
  if (error) return res.status(400).json({ error });
  if (await db.prepare('SELECT 1 FROM people WHERE lower(name) = lower(?)').get(value.name)) {
    return res.status(409).json({ error: `${value.name} is already in the household` });
  }
  if (value.user_id && await db.prepare('SELECT 1 FROM people WHERE user_id = ?').get(value.user_id)) {
    return res.status(409).json({ error: 'that login is already linked to someone' });
  }
  const used = (await db.prepare('SELECT color FROM people').all()).map(r => r.color);
  const id = (await db.prepare('INSERT INTO people (name, color, user_id) VALUES (?, ?, ?)')
    .run(value.name, value.color || nextColor(used), value.user_id ?? null)).lastInsertRowid;
  res.status(201).json(await personRow(id));
});

app.put('/api/people/:id', async (req, res) => {
  const existing = await db.prepare('SELECT * FROM people WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const { value, error } = normalizePerson(req.body, { partial: true });
  if (error) return res.status(400).json({ error });
  if (value.name && await db.prepare('SELECT 1 FROM people WHERE lower(name) = lower(?) AND id != ?').get(value.name, existing.id)) {
    return res.status(409).json({ error: `${value.name} is already in the household` });
  }
  if (value.user_id && await db.prepare('SELECT 1 FROM people WHERE user_id = ? AND id != ?').get(value.user_id, existing.id)) {
    return res.status(409).json({ error: 'that login is already linked to someone' });
  }
  const cols = Object.keys(value);
  if (cols.length) {
    await db.prepare(`UPDATE people SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...cols.map(c => value[c]), existing.id);
  }
  res.json(await personRow(existing.id));
});

// Remove a person. Everything of theirs moves to ?into=<person id> (e.g. merging
// a duplicate) or, by default, to Shared. Their paychecks move too, or are
// dropped when there's no one to move them to.
app.delete('/api/people/:id', async (req, res) => {
  const existing = await db.prepare('SELECT * FROM people WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const into = await resolveRowPerson(req.query.into ?? null);
  if (into.error) return res.status(400).json({ error: into.error });
  if (into.id === existing.id) return res.status(400).json({ error: 'cannot merge a person into themselves' });
  const target = into.id ?? null;
  // A login-linked person would just be recreated (empty) at their next sign-in,
  // so they can only be merged into someone — and their login comes along when
  // the target has none (fixing a duplicate made before they first signed in).
  if (existing.user_id && target == null) {
    return res.status(400).json({ error: `${existing.name} signs in with their own login — merge them into another person, or remove their finance group in Authentik first` });
  }
  const targetRow = target == null ? null : await db.prepare('SELECT user_id FROM people WHERE id = ?').get(target);
  const moveLogin = existing.user_id && targetRow && !targetRow.user_id;
  const moved = {};
  await db.transaction(async () => {
    if (moveLogin) {
      await db.prepare('UPDATE people SET user_id = NULL WHERE id = ?').run(existing.id);
      await db.prepare('UPDATE people SET user_id = ? WHERE id = ?').run(existing.user_id, target);
    }
    for (const t of ['transactions', 'subscriptions', 'reminders', 'savings_contributions']) {
      moved[t] = (await db.prepare(`UPDATE ${t} SET person_id = ? WHERE person_id = ?`).run(target, existing.id)).changes;
    }
    await db.prepare("UPDATE rules SET action_value = ? WHERE action_type = 'set_person' AND action_value = ?")
      .run(target == null ? 'shared' : String(target), String(existing.id));
    await changePaychecks(list => (target == null
      ? list.filter(p => p.person_id !== existing.id)
      : list.map(p => p.person_id === existing.id ? { ...p, person_id: target } : p)));
    await db.prepare('DELETE FROM people WHERE id = ?').run(existing.id);
  })();
  res.json({ ok: true, moved_to: target, moved, login_moved: !!moveLogin });
});

// ─── PAYCHECKS (household income) ─────────────────────────────────────────────
// One saved paycheck per earner (or per job), so logging anyone's regular pay is
// one tap instead of retyping a full transaction. Stored as a JSON array in
// app_settings under 'paychecks' (validation lives in lib/paychecks.js); each
// points at a household person. A paycheck's next payday is derived from the
// last income logged from its payee BY that person, plus its frequency, so
// there's no stored "next date" to drift and two people at one employer don't
// collide. Logging still goes through POST /api/transactions. Saving/removing a
// paycheck is admin-only (db/rbac.js default-deny); any member can log income.

const { newId: newPaycheckId, nextPayday, normalizePaycheck,
        parsePaychecks, migrateLegacyDefault } = require('./lib/paychecks');

async function savePaychecks(list) {
  await db.prepare("INSERT INTO app_settings (key, value) VALUES ('paychecks', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
    .run(JSON.stringify(list));
}

// The first admin's person: the household's original (and until now only) earner.
async function ownerPersonId() {
  const admin = await db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
  return admin ? await ensurePersonForUser(admin.id) : null;
}

async function loadPaychecks() {
  const raw = (await db.prepare("SELECT value FROM app_settings WHERE key = 'paychecks'").get())?.value;
  if (raw === undefined) {
    // Never saved: carry over PR #66's single default as the owner's paycheck.
    const legacy = (await db.prepare("SELECT value FROM app_settings WHERE key = 'default_income'").get())?.value;
    const list = migrateLegacyDefault(legacy, await ownerPersonId());
    await savePaychecks(list);
    return list;
  }
  const list = parsePaychecks(raw);
  // PR #67 saved the earner as free text; point those at a person (matched by
  // name, or created) once and save.
  if (list.some(p => !p.person_id)) {
    // Earners were typed by hand ("Priya") while logins carry full names
    // ("Priya Rao"), so match on the person's name OR their login's display
    // name / username, exact first, then a unique first name; only a name that
    // matches no one becomes a new (login-less) person.
    const candidates = async () => (await db.prepare(`
      SELECT p.id, p.name, u.display_name, u.username FROM people p LEFT JOIN users u ON u.id = p.user_id
    `).all()).map(r => ({ id: r.id, name: r.name,
      aliases: [r.display_name, String(r.username || '').split('@')[0]].filter(Boolean) }));
    // One at a time: a person created for one earner must be found by the next.
    const fixed = [];
    for (const { earner, ...p } of list) {
      if (p.person_id) { fixed.push(p); continue; }
      const who = String(earner).trim().slice(0, 40) || 'Earner';
      const match = matchPersonByName(who, await candidates());
      if (!match) console.log(`[people] paycheck earner "${who}" matched no one — created a person for it`);
      fixed.push({ ...p, person_id: match ? match.id : await createPerson(who) });
    }
    await savePaychecks(fixed);
    return fixed;
  }
  return list;
}

// Add the earner's name/colour and last_date / next_date from logged income.
async function withPaydays(p) {
  const person = await db.prepare('SELECT name, color FROM people WHERE id = ?').get(p.person_id);
  const lastDate = (await db.prepare(
    'SELECT MAX(date) AS d FROM transactions WHERE amount > 0 AND lower(payee) = lower(?) AND person_id = ?'
  ).get(p.payee, p.person_id))?.d || null;
  const nextDate = nextPayday(lastDate, p.frequency);
  return { ...p, earner: person?.name || 'Removed person', color: person?.color || SHARED_COLOR,
           last_date: lastDate, next_date: nextDate };
}

// Guess a frequency from the median gap between recent paychecks from one payee.
async function inferIncomeFrequency(payee) {
  const days = (await db.prepare(`
    SELECT DISTINCT date FROM transactions
    WHERE amount > 0 AND lower(payee) = lower(?)
    ORDER BY date DESC LIMIT 6
  `).all(payee)).map(r => Date.parse(r.date) / 86400000);
  if (days.length < 2) return 'weekly';
  const gaps = days.slice(1).map((d, i) => days[i] - d).sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return median <= 10 ? 'weekly' : median <= 20 ? 'biweekly' : 'monthly';
}

async function checkPaycheckPerson(value) {
  return await db.prepare('SELECT 1 FROM people WHERE id = ? AND active = 1').get(value.person_id)
    ? null : 'person_id must be an active household person';
}

app.get('/api/income/paychecks', async (req, res) => {
  const paychecks = await Promise.all((await loadPaychecks()).map(p => withPaydays(p)));
  let suggestion = null;
  if (!paychecks.length) {
    // Nothing saved yet — suggest the most recent income so the first paycheck
    // logged through the form can be remembered with one tick.
    const last = await db.prepare(`
      SELECT payee, amount, category, person_id FROM transactions
      WHERE amount > 0 ORDER BY date DESC, id DESC LIMIT 1
    `).get();
    if (last) {
      suggestion = { payee: last.payee, amount: last.amount, category: last.category || null,
                     notes: null, frequency: await inferIncomeFrequency(last.payee), person_id: last.person_id };
    }
  }
  res.json({ paychecks, suggestion });
});

// The paychecks are one JSON list, so a change is read-list, edit, write-list.
// One change at a time (a lock held to the end of the transaction), or two saves
// at the same moment would each write a list without the other's paycheck.
// `edit(list)` returns the new list, or null for "not found".
const PAYCHECKS_LOCK = 7201;
const changePaychecks = edit => db.transaction(async () => {
  await db.prepare('SELECT pg_advisory_xact_lock(?)').get(PAYCHECKS_LOCK);
  const next = edit(await loadPaychecks());
  if (next) await savePaychecks(next);
  return !!next;
})();

// Validated paycheck from a request body: { value } or { error }.
async function readPaycheck(body) {
  const { value, error } = normalizePaycheck(body);
  if (error) return { error };
  // Canonical spelling, so the payday lookup matches what the transaction was saved under.
  value.payee = await resolvePayee(db, value.payee);
  const bad = await checkPaycheckPerson(value);
  return bad ? { error: bad } : { value };
}

app.post('/api/income/paychecks', async (req, res) => {
  const { value, error } = await readPaycheck(req.body);
  if (error) return res.status(400).json({ error });
  const paycheck = { id: newPaycheckId(), ...value };
  await changePaychecks(list => [...list, paycheck]);
  res.status(201).json(await withPaydays(paycheck));
});

app.put('/api/income/paychecks/:id', async (req, res) => {
  const { id } = req.params;
  if (!(await loadPaychecks()).some(p => p.id === id)) return res.status(404).json({ error: 'paycheck not found' });
  const { value, error } = await readPaycheck(req.body);
  if (error) return res.status(400).json({ error });
  const paycheck = { id, ...value };
  const found = await changePaychecks(list => (list.some(p => p.id === id) ? list.map(p => (p.id === id ? paycheck : p)) : null));
  if (!found) return res.status(404).json({ error: 'paycheck not found' });
  res.json(await withPaydays(paycheck));
});

app.delete('/api/income/paychecks/:id', async (req, res) => {
  const { id } = req.params;
  const found = await changePaychecks(list => (list.some(p => p.id === id) ? list.filter(p => p.id !== id) : null));
  if (!found) return res.status(404).json({ error: 'paycheck not found' });
  res.json({ ok: true });
});

// ─── SUBSCRIPTIONS ────────────────────────────────────────────────────────────

app.get('/api/subscriptions', async (req, res) => {
  const { active } = req.query;
  const conds = [], params = [];
  if (active !== undefined) { conds.push('active = ?'); params.push(parseInt(active)); }
  const pf = await reqPersonFilter(req);
  if (pf) { conds.push(pf.sql); params.push(...pf.params); }
  let sql = 'SELECT * FROM subscriptions' + (conds.length ? ' WHERE ' + conds.join(' AND ') : '');
  sql += ' ORDER BY next_due_date ASC';
  res.json(await db.prepare(sql).all(...params));
});

// Detect subscriptions from transactions tagged with subscription-like categories
// Detect price hikes — for each active subscription, compare the most recent
// matching transaction amount to the stored expected amount.
app.get('/api/subscriptions/price-alerts', async (req, res) => {
  const subs = await db.prepare('SELECT * FROM subscriptions WHERE active = 1').all();
  const alerts = [];

  for (const s of subs) {
    const matchName = (s.payee && s.payee.trim()) || s.name;
    if (!matchName) continue;

    // Find the two most recent matching expense transactions
    const txs = await db.prepare(`
      SELECT amount, date FROM transactions
      WHERE amount < 0
        AND lower(payee) = lower(?)
        AND date >= sl_date('-90 days')
      ORDER BY date DESC
      LIMIT 2
    `).all(matchName);

    if (!txs.length) continue;

    const latest    = Math.abs(txs[0].amount);
    const expected  = Math.abs(s.amount);
    const previous  = txs[1] ? Math.abs(txs[1].amount) : expected;
    const baseline  = Math.max(expected, previous);

    // Flag if the latest charge is meaningfully higher than baseline
    // (>$0.50 OR >2% — whichever is larger)
    const minDelta = Math.max(0.50, baseline * 0.02);
    if (latest > baseline + minDelta) {
      alerts.push({
        id: s.id,
        name: s.name,
        category: s.category,
        previous_amount: baseline,
        current_amount: latest,
        last_charge_date: txs[0].date,
        increase: latest - baseline,
        pct_increase: baseline > 0 ? ((latest - baseline) / baseline) * 100 : 0
      });
    }
  }

  // Sort by largest dollar increase first
  alerts.sort((a, b) => b.increase - a.increase);
  res.json(alerts);
});

app.get('/api/subscriptions/detect', async (req, res) => {
  // Find all unique payees from transactions where category contains 'subscription'
  const detected = await db.prepare(`
    SELECT
      (array_agg(payee ORDER BY date DESC, id DESC))[1]    AS payee,
      (array_agg(category ORDER BY date DESC, id DESC))[1] AS category,
      AVG(ABS(amount))                          AS avg_amount,
      MAX(date)                                 AS last_date,
      COUNT(DISTINCT left(date, 7))   AS months_seen,
      COUNT(*)                                  AS total_txns
    FROM transactions
    WHERE amount < 0
      AND lower(category) LIKE '%subscription%'
    GROUP BY lower(payee)
    ORDER BY avg_amount DESC
  `).all();

  // Filter out payees already tracked in subscriptions table
  const tracked = new Set(
    (await db.prepare('SELECT lower(name) as n FROM subscriptions').all()).map(r => r.n)
  );
  const trackedPayees = new Set(
    (await db.prepare('SELECT lower(payee) as p FROM subscriptions WHERE payee IS NOT NULL').all()).map(r => r.p)
  );

  const suggestions = detected.filter(
    r => !tracked.has(r.payee.toLowerCase()) && !trackedPayees.has(r.payee.toLowerCase())
  );

  res.json(suggestions);
});

app.get('/api/subscriptions/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.post('/api/subscriptions', async (req, res) => {
  const { name, amount, billing_cycle, next_due_date, category, payee, notes } = req.body;
  if (!name || amount === undefined || !billing_cycle || !next_due_date) {
    return res.status(400).json({ error: 'name, amount, billing_cycle, next_due_date are required' });
  }
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  const result = await db.prepare(`
    INSERT INTO subscriptions (name, amount, billing_cycle, next_due_date, category, payee, notes, person_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(name, parseFloat(amount), billing_cycle, next_due_date, category || null,
        payee ? await resolvePayee(db, payee) : null, notes || null, who.given ? who.id : await mePersonId(req));
  res.json(await db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(result.lastInsertRowid));
});

app.put('/api/subscriptions/:id', async (req, res) => {
  const existing = await db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const fields = ['name', 'amount', 'billing_cycle', 'next_due_date', 'category', 'payee', 'notes', 'active'];
  const updates = {};
  fields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (updates.amount) updates.amount = parseFloat(updates.amount);
  if (updates.active !== undefined) updates.active = toFlag(updates.active);
  if (updates.payee) updates.payee = await resolvePayee(db, updates.payee);
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  if (who.given) updates.person_id = who.id;

  if (Object.keys(updates).length === 0) return res.json(existing);
  const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  await db.prepare(`UPDATE subscriptions SET ${setClauses} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  res.json(await db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(req.params.id));
});

app.delete('/api/subscriptions/:id', async (req, res) => {
  const result = await db.prepare('DELETE FROM subscriptions WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Look for a recent matching transaction so "Mark Paid" doesn't double-record
// a bill the user already entered manually or imported via CSV.
// Match window: ±5 days, amount tolerance = max($0.50, 2%).
async function findRecentMatchingExpense(payee, amount) {
  if (!payee || !amount) return null;
  const tolerance = Math.max(0.50, Math.abs(amount) * 0.02);
  return await db.prepare(`
    SELECT id, date, payee, amount FROM transactions
    WHERE lower(payee) = lower(?)
      AND amount < 0
      AND ABS(amount - ?) <= ?
      AND date >= sl_date('-5 days')
      AND date <= sl_date('+5 days')
    ORDER BY date DESC, id DESC
    LIMIT 1
  `).get(payee, -Math.abs(amount), tolerance) || null;
}

// Paying locks the row for the whole request. Requests interleave at every
// await, so without the lock a double tap runs two of these side by side: both
// look for an existing charge before either has written one, and both add it.
app.post('/api/subscriptions/:id/pay', async (req, res) => {
  const paid = await db.transaction(async () => {
    const sub = await db.prepare('SELECT * FROM subscriptions WHERE id = ? FOR UPDATE').get(req.params.id);
    if (!sub) return null;
    const today = new Date().toISOString().split('T')[0];
    const d = new Date(sub.next_due_date + 'T00:00:00');
    if (sub.billing_cycle === 'monthly') d.setMonth(d.getMonth() + 1);
    else if (sub.billing_cycle === 'yearly') d.setFullYear(d.getFullYear() + 1);
    else if (sub.billing_cycle === 'weekly') d.setDate(d.getDate() + 7);
    const nextDate = d.toISOString().slice(0, 10);
    await db.prepare('UPDATE subscriptions SET next_due_date = ? WHERE id = ?').run(nextDate, sub.id);

    // Skip inserting a transaction if one already exists for this charge.
    const matchPayee = (sub.payee && sub.payee.trim()) || sub.name;
    const existing = await findRecentMatchingExpense(matchPayee, sub.amount);
    if (existing) {
      return {
        next_due_date: nextDate,
        transaction_id: existing.id,
        skipped: true,
        matched: { id: existing.id, date: existing.date }
      };
    }

    const txResult = await db.prepare(
      'INSERT INTO transactions (date, payee, category, amount, notes, source, person_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(today, await resolvePayee(db, sub.name), sub.category || 'Subscriptions', -Math.abs(sub.amount), `Subscription: ${sub.name}`, 'subscription', sub.person_id ?? null);
    return { next_due_date: nextDate, transaction_id: txResult.lastInsertRowid, skipped: false };
  })();
  if (!paid) return res.status(404).json({ error: 'Not found' });
  res.json(paid);
});

// ─── REMINDERS ────────────────────────────────────────────────────────────────

app.get('/api/reminders', async (req, res) => {
  const { paid, upcoming_days } = req.query;
  let sql = 'SELECT * FROM reminders WHERE 1=1';
  const params = [];

  if (paid !== undefined) {
    sql += ' AND paid = ?';
    params.push(parseInt(paid));
  }
  if (upcoming_days) {
    sql += ' AND due_date <= sl_date(? || \' days\')';
    params.push(`+${upcoming_days}`);
  }
  const pf = await reqPersonFilter(req);
  if (pf) { sql += ` AND ${pf.sql}`; params.push(...pf.params); }
  sql += ' ORDER BY due_date ASC';
  res.json(await db.prepare(sql).all(...params));
});

// Detect bill reminders from previous month's transactions
app.get('/api/reminders/detect', async (req, res) => {
  // Bill-like category keywords — things you have to pay, not things you choose to buy
  const BILL_KEYWORDS = [
    'utility', 'utilities', 'electric', 'electricity', 'gas', 'natural gas',
    'water', 'sewer', 'trash', 'internet', 'cable', 'broadband', 'fiber',
    'phone', 'mobile', 'wireless', 'cell', 'telephone', 'landline',
    'insurance', 'mortgage', 'rent', 'hoa', 'homeowner', 'association',
    'loan', 'auto loan', 'student loan', 'car payment',
    'bill', 'bills', 'subscription', 'streaming', 'dues', 'fee', 'fees'
  ];

  const conditions = BILL_KEYWORDS.map(() => "lower(category) LIKE ?").join(' OR ');
  const likeParams = BILL_KEYWORDS.map(k => `%${k}%`);

  // Previous month in YYYY-MM format
  const today = new Date();
  const prevMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const prevMonthStr = `${prevMonth.getFullYear()}-${String(prevMonth.getMonth() + 1).padStart(2, '0')}`;
  const currentMonthStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;

  const rows = await db.prepare(`
    SELECT
      (array_agg(payee ORDER BY date DESC, id DESC))[1]    AS payee,
      (array_agg(category ORDER BY date DESC, id DESC))[1] AS category,
      ABS(AVG(amount))                        AS avg_amount,
      MAX(date)                               AS last_date,
      sl_day(MAX(date))  AS day_of_month
    FROM transactions
    WHERE amount < 0
      AND left(date, 7) = ?
      AND (${conditions})
    GROUP BY lower(payee)
    ORDER BY avg_amount DESC
  `).all(prevMonthStr, ...likeParams);

  // Get existing unpaid reminder titles to avoid duplicates
  const existingTitles = new Set(
    (await db.prepare("SELECT lower(title) as t FROM reminders WHERE paid = 0").all()).map(r => r.t)
  );

  const suggestions = rows
    .filter(r => !existingTitles.has(r.payee.toLowerCase()))
    .map(r => {
      // Project due date: same day of month in current month
      const dom = Math.min(r.day_of_month, 28); // cap at 28 for Feb safety
      const dueDate = `${currentMonthStr}-${String(dom).padStart(2, '0')}`;
      return {
        payee: r.payee,
        category: r.category,
        avg_amount: parseFloat(r.avg_amount.toFixed(2)),
        last_date: r.last_date,
        suggested_due: dueDate
      };
    });

  res.json({ suggestions, prev_month: prevMonthStr });
});

app.get('/api/reminders/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM reminders WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.post('/api/reminders', async (req, res) => {
  const { title, due_date, amount, category, recurring, recur_days, notes } = req.body;
  if (!title || !due_date) return res.status(400).json({ error: 'title and due_date are required' });
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  const result = await db.prepare(`
    INSERT INTO reminders (title, due_date, amount, category, recurring, recur_days, notes, person_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(title, due_date, amount || null, category || null, recurring ? 1 : 0, recur_days || null, notes || null,
         who.given ? who.id : await mePersonId(req));
  res.json(await db.prepare('SELECT * FROM reminders WHERE id = ?').get(result.lastInsertRowid));
});

app.put('/api/reminders/:id', async (req, res) => {
  const existing = await db.prepare('SELECT * FROM reminders WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const fields = ['title', 'due_date', 'amount', 'category', 'recurring', 'recur_days', 'paid', 'paid_date', 'notes'];
  const updates = {};
  fields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  // A cleared number field arrives as '': that means "no value".
  for (const f of ['amount', 'recur_days']) if (updates[f] === '') updates[f] = null;
  for (const f of ['recurring', 'paid']) if (updates[f] !== undefined) updates[f] = toFlag(updates[f]);
  const who = await resolveRowPerson(req.body.person_id);
  if (who.error) return res.status(400).json({ error: who.error });
  if (who.given) updates.person_id = who.id;
  if (Object.keys(updates).length === 0) return res.json(existing);
  const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  await db.prepare(`UPDATE reminders SET ${setClauses} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  res.json(await db.prepare('SELECT * FROM reminders WHERE id = ?').get(req.params.id));
});

app.delete('/api/reminders/:id', async (req, res) => {
  const result = await db.prepare('DELETE FROM reminders WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Locks the row like the subscription route above.
app.post('/api/reminders/:id/pay', async (req, res) => {
  const paid = await db.transaction(async () => {
    const reminder = await db.prepare('SELECT * FROM reminders WHERE id = ? FOR UPDATE').get(req.params.id);
    if (!reminder) return null;

    const today = new Date().toISOString().split('T')[0];
    await db.prepare('UPDATE reminders SET paid = 1, paid_date = ? WHERE id = ?').run(today, reminder.id);

    let transaction_id = null;
    let skipped = false;
    if (reminder.amount) {
      const existing = await findRecentMatchingExpense(reminder.title, reminder.amount);
      if (existing) {
        transaction_id = existing.id;
        skipped = true;
      } else {
        const txResult = await db.prepare(
          'INSERT INTO transactions (date, payee, category, amount, notes, source, person_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(today, await resolvePayee(db, reminder.title), reminder.category || 'Bills', -Math.abs(reminder.amount), `Bill: ${reminder.title}`, 'bill', reminder.person_id ?? null);
        transaction_id = txResult.lastInsertRowid;
      }
    }

    let next = null;
    if (reminder.recurring && reminder.recur_days) {
      const nextDate = new Date(today);
      nextDate.setDate(nextDate.getDate() + reminder.recur_days);
      const nextDue = nextDate.toISOString().split('T')[0];
      const r = await db.prepare(`
        INSERT INTO reminders (title, due_date, amount, category, recurring, recur_days, notes, person_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(reminder.title, nextDue, reminder.amount, reminder.category, 1, reminder.recur_days, reminder.notes, reminder.person_id ?? null);
      next = await db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.lastInsertRowid);
    }

    return {
      paid: await db.prepare('SELECT * FROM reminders WHERE id = ?').get(reminder.id),
      next,
      transaction_id,
      skipped
    };
  })();
  if (!paid) return res.status(404).json({ error: 'Not found' });
  res.json(paid);
});

// ─── CHARTS ───────────────────────────────────────────────────────────────────

app.get('/api/charts/monthly-by-payee', async (req, res) => {
  const { month } = req.query;
  const pf = await reqPersonFilter(req);
  const where = (month ? 'WHERE left(date, 7) = ? AND amount < 0' : 'WHERE amount < 0') + (pf ? ` AND ${pf.sql}` : '');
  const params = [...(month ? [month] : []), ...(pf ? pf.params : [])];
  const rows = await db.prepare(`
    SELECT MIN(payee) AS payee, SUM(amount) as total, COUNT(*) as count
    FROM transactions ${where}
    GROUP BY lower(payee) ORDER BY total ASC LIMIT 20
  `).all(...params);
  res.json(rows);
});

app.get('/api/charts/spending-trend', async (req, res) => {
  const ytd = req.query.range === 'ytd';
  const months = parseInt(req.query.months) || 6;
  // Anchor to the start of a full calendar month (or the year, for ytd) so the
  // oldest bar is never a partial month — sl_date('-N months') would clip
  // the first bar to today's day-of-month and drop early-month transactions.
  const boundary = ytd ? "sl_date('start of year')" : "sl_date('start of month', ?)";
  const pf = await reqPersonFilter(req);
  const rows = await db.prepare(`
    SELECT left(date, 7) as month,
           SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END) as expenses,
           SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) as income
    FROM transactions
    WHERE date >= ${boundary} ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY month ORDER BY month ASC
  `).all(...(ytd ? [] : [`-${months - 1} months`]), ...(pf ? pf.params : []));
  res.json(rows);
});

app.get('/api/charts/category-breakdown', async (req, res) => {
  const { month } = req.query;
  const pf = await reqPersonFilter(req);
  const where = (month
    ? 'WHERE left(date, 7) = ? AND amount < 0'
    : 'WHERE amount < 0') + (pf ? ` AND ${pf.sql}` : '');
  const params = [...(month ? [month] : []), ...(pf ? pf.params : [])];
  const rows = await db.prepare(`
    SELECT COALESCE(category, 'Uncategorized') as category,
           SUM(ABS(amount)) as total, COUNT(*) as count
    FROM transactions ${where}
    GROUP BY category ORDER BY total DESC
  `).all(...params);
  res.json(rows);
});

app.get('/api/charts/category-monthly', async (req, res) => {
  const ytd = req.query.range === 'ytd';
  const months = parseInt(req.query.months) || 6;
  // Same full-month/year anchoring as spending-trend — never clip the first bar.
  const boundary = ytd ? "sl_date('start of year')" : "sl_date('start of month', ?)";
  const pf = await reqPersonFilter(req);
  const rows = await db.prepare(`
    SELECT left(date, 7) as month,
           COALESCE(category, 'Uncategorized') as category,
           SUM(ABS(amount)) as total
    FROM transactions
    WHERE amount < 0 AND date >= ${boundary} ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY month, category
    ORDER BY month ASC, transactions.category NULLS FIRST
  `).all(...(ytd ? [] : [`-${months - 1} months`]), ...(pf ? pf.params : []));
  res.json(rows);
});

app.get('/api/charts/available-months', async (req, res) => {
  const rows = await db.prepare(
    'SELECT DISTINCT left(date, 7) as month FROM transactions ORDER BY month DESC'
  ).all();
  res.json(rows.map(r => r.month));
});

app.get('/api/charts/category-trend', async (req, res) => {
  const category = String(req.query.category || '').trim();
  if (!category) return res.status(400).json({ error: 'category required' });
  const months = Math.max(2, Math.min(24, parseInt(req.query.months) || 6));
  const pf = await reqPersonFilter(req);

  const rows = await db.prepare(`
    SELECT
      left(date, 7) as month,
      sl_day(date) as day,
      SUM(ABS(amount)) as total
    FROM transactions
    WHERE amount < 0
      AND lower(category) = lower(?)
      AND date >= sl_date('start of month', ?)
      ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY month, day
    ORDER BY month ASC, day ASC
  `).all(category, `-${months - 1} months`, ...(pf ? pf.params : []));

  res.json(rows);
});

app.get('/api/charts/payee-trend', async (req, res) => {
  const payee = String(req.query.payee || '').trim();
  if (!payee) return res.status(400).json({ error: 'payee required' });
  const months = Math.max(2, Math.min(24, parseInt(req.query.months) || 6));
  const pf = await reqPersonFilter(req);

  const rows = await db.prepare(`
    SELECT
      left(date, 7) as month,
      sl_day(date) as day,
      SUM(ABS(amount)) as total
    FROM transactions
    WHERE amount < 0
      AND lower(payee) = lower(?)
      AND date >= sl_date('start of month', ?)
      ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY month, day
    ORDER BY month ASC, day ASC
  `).all(payee, `-${months - 1} months`, ...(pf ? pf.params : []));

  res.json(rows);
});

app.get('/api/charts/spending-heatmap', async (req, res) => {
  const year = /^\d{4}$/.test(req.query.year) ? req.query.year : String(new Date().getFullYear());
  const pf = await reqPersonFilter(req);
  const rows = await db.prepare(`
    SELECT date, SUM(ABS(amount)) as total
    FROM transactions
    WHERE amount < 0 AND left(date, 4) = ? ${pf ? `AND ${pf.sql}` : ''}
    GROUP BY date
    ORDER BY date
  `).all(year, ...(pf ? pf.params : []));
  res.json(rows);
});

// Income and spending per person per month — the "who earned / who spent"
// charts. One row per (month, person); person_id NULL is Shared.
app.get('/api/charts/person-monthly', async (req, res) => {
  const ytd = req.query.range === 'ytd';
  const months = Math.max(1, Math.min(36, parseInt(req.query.months) || 6));
  const boundary = ytd ? "sl_date('start of year')" : "sl_date('start of month', ?)";
  const rows = await db.prepare(`
    SELECT left(date, 7) AS month, person_id,
           SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)      AS income,
           SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END) AS expenses
    FROM transactions
    WHERE date >= ${boundary}
    GROUP BY month, person_id
    ORDER BY month ASC, person_id NULLS FIRST
  `).all(...(ytd ? [] : [`-${months - 1} months`]));
  res.json(rows);
});

// Spending per category split by person, for one month (or all time).
app.get('/api/charts/category-by-person', async (req, res) => {
  const { month } = req.query;
  const rows = await db.prepare(`
    SELECT COALESCE(category, 'Uncategorized') AS category, person_id, SUM(ABS(amount)) AS total
    FROM transactions
    WHERE amount < 0 ${month ? "AND left(date, 7) = ?" : ''}
    GROUP BY COALESCE(category, 'Uncategorized'), person_id
    ORDER BY total DESC
  `).all(...(month ? [month] : []));
  res.json(rows);
});

// ─── YEAR IN REVIEW ───────────────────────────────────────────────────────────

app.get('/api/year-review/:year', async (req, res) => {
  const year = req.params.year;
  if (!/^\d{4}$/.test(year)) return res.status(400).json({ error: 'Invalid year' });
  // ?person= narrows every figure to one person (or Shared); by_person and
  // monthly_by_person always cover the whole household.
  const pf = await reqPersonFilter(req);
  const andP = pf ? ` AND ${pf.sql}` : '';
  const pp = pf ? pf.params : [];

  const summary = await db.prepare(`
    SELECT
      SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)        AS total_income,
      ABS(SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END))   AS total_expenses,
      SUM(amount)                                              AS net,
      COUNT(*)                                                 AS tx_count
    FROM transactions
    WHERE left(date, 4) = ?${andP}
  `).get(year, ...pp);

  const monthly = await db.prepare(`
    SELECT
      substr(date, 6, 2)                                        AS month,
      SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)           AS income,
      ABS(SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END))      AS expenses
    FROM transactions
    WHERE left(date, 4) = ?${andP}
    GROUP BY month
    ORDER BY month
  `).all(year, ...pp);

  const categories = await db.prepare(`
    SELECT
      COALESCE(category, 'Uncategorized') AS category,
      SUM(ABS(amount))                    AS total,
      COUNT(*)                            AS count
    FROM transactions
    WHERE left(date, 4) = ? AND amount < 0${andP}
    GROUP BY category
    ORDER BY total DESC
    LIMIT 10
  `).all(year, ...pp);

  const top_expenses = await db.prepare(`
    SELECT id, date, payee, category, amount, notes, person_id
    FROM transactions
    WHERE left(date, 4) = ? AND amount < 0${andP}
    ORDER BY amount ASC
    LIMIT 5
  `).all(year, ...pp);

  const by_person = await splitByPerson(db, "left(date, 4) = ?", [year]);
  const monthly_by_person = await db.prepare(`
    SELECT substr(date, 6, 2) AS month, person_id,
           SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)      AS income,
           SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END) AS expenses
    FROM transactions
    WHERE left(date, 4) = ?
    GROUP BY month, person_id
    ORDER BY month, person_id NULLS FIRST
  `).all(year);

  const available_years = (await db.prepare(`
    SELECT DISTINCT left(date, 4) AS year
    FROM transactions
    ORDER BY year DESC
  `).all()).map(r => r.year);

  res.json({
    year,
    summary: {
      total_income:   summary.total_income   || 0,
      total_expenses: summary.total_expenses || 0,
      net:            summary.net            || 0,
      tx_count:       summary.tx_count       || 0
    },
    monthly,
    categories,
    top_expenses,
    by_person,
    monthly_by_person,
    available_years
  });
});

// ─── RULES CRUD ───────────────────────────────────────────────────────────────

const VALID_FIELDS = new Set(['payee', 'notes', 'amount']);
const VALID_OPS    = new Set(['contains', 'equals', 'starts_with', 'ends_with', 'gt', 'lt', 'gte', 'lte', 'eq']);
const VALID_ACTIONS = new Set(['set_category', 'set_person']);

app.get('/api/rules', async (req, res) => {
  res.json(await db.prepare('SELECT * FROM rules ORDER BY priority DESC, id ASC').all());
});

app.post('/api/rules', async (req, res) => {
  const { name, condition_field, condition_op, condition_value, action_type, action_value, priority = 0 } = req.body;
  if (!name?.trim() || !condition_field || !condition_op || !condition_value?.trim() || !action_type || !action_value?.trim()) {
    return res.status(400).json({ error: 'All fields are required' });
  }
  if (!VALID_FIELDS.has(condition_field))  return res.status(400).json({ error: 'Invalid condition field' });
  if (!VALID_OPS.has(condition_op))        return res.status(400).json({ error: 'Invalid condition operator' });
  if (!VALID_ACTIONS.has(action_type))     return res.status(400).json({ error: 'Invalid action type' });
  const actionErr = await validateRuleAction(action_type, action_value);
  if (actionErr) return res.status(400).json({ error: actionErr });

  const result = await db.prepare(
    'INSERT INTO rules (name, condition_field, condition_op, condition_value, action_type, action_value, priority) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(name.trim(), condition_field, condition_op, condition_value.trim(), action_type, action_value.trim(), parseInt(priority) || 0);
  res.json(await db.prepare('SELECT * FROM rules WHERE id = ?').get(result.lastInsertRowid));
});

app.put('/api/rules/:id', async (req, res) => {
  const rule = await db.prepare('SELECT * FROM rules WHERE id = ?').get(req.params.id);
  if (!rule) return res.status(404).json({ error: 'Not found' });
  const { name, condition_field, condition_op, condition_value, action_type, action_value, priority, enabled } = req.body;
  if (action_type !== undefined && !VALID_ACTIONS.has(action_type)) return res.status(400).json({ error: 'Invalid action type' });
  if (action_type !== undefined || action_value !== undefined) {
    const actionErr = await validateRuleAction(action_type ?? rule.action_type, action_value ?? rule.action_value);
    if (actionErr) return res.status(400).json({ error: actionErr });
  }
  await db.prepare(`UPDATE rules SET name=?, condition_field=?, condition_op=?, condition_value=?,
    action_type=?, action_value=?, priority=?, enabled=? WHERE id=?`).run(
    name ?? rule.name, condition_field ?? rule.condition_field,
    condition_op ?? rule.condition_op, condition_value ?? rule.condition_value,
    action_type ?? rule.action_type, action_value ?? rule.action_value,
    priority !== undefined ? parseInt(priority) : rule.priority,
    enabled !== undefined ? (enabled ? 1 : 0) : rule.enabled,
    req.params.id
  );
  res.json(await db.prepare('SELECT * FROM rules WHERE id = ?').get(req.params.id));
});

app.delete('/api/rules/:id', async (req, res) => {
  const result = await db.prepare('DELETE FROM rules WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Apply all enabled rules to every existing transaction
app.post('/api/rules/apply', async (req, res) => {
  const rules = await db.prepare('SELECT * FROM rules WHERE enabled = 1 ORDER BY priority DESC, id ASC').all();
  if (!rules.length) return res.json({ updated: 0 });

  const update = db.prepare("UPDATE transactions SET category=?, person_id=?, updated_at=sl_datetime() WHERE id=?");
  let updated  = 0;

  await db.transaction(async () => {
    // FOR UPDATE: an edit made meanwhile waits instead of being overwritten.
    const txs = await db.prepare('SELECT * FROM transactions ORDER BY id FOR UPDATE').all();
    for (const tx of txs) {
      const resolved = await applyRules({ payee: tx.payee, amount: tx.amount, notes: tx.notes, category: tx.category });
      const person = resolved.person_id !== undefined ? resolved.person_id : tx.person_id;
      if (resolved.category !== tx.category || person !== tx.person_id) {
        await update.run(resolved.category, person, tx.id);
        updated++;
      }
    }
  })();

  res.json({ updated });
});

// ─── NATURAL-LANGUAGE QUERY (local oMLX → read-only SQL) ──────────────────────
// Ask a plain-English question ("how much on coffee since March?"); the local
// oMLX model translates it to a single SELECT over a read-only view of the DB;
// we validate + execute it on the readonly handle and return rows + a one-line
// summary. The LLM output is treated as UNTRUSTED — see validateReadonlySql.

// Local LLM (oMLX). Same address/style as temporal/activities.js, but its OWN
// model var so the query model can differ from the receipt-vision model.
// /v1/chat/completions is oMLX's OpenAI-compatible endpoint (it does NOT serve
// Ollama's /api/generate). NLQUERY_ENABLED gates the whole feature off.
// Legacy OLLAMA_* vars are still honored so a deploy mid-migration keeps working.
const { chat: llmChat, pickBaseUrl } = require('./lib/llm');

const LLM_BASE_URL = pickBaseUrl(
  process.env.NLQUERY_LLM_BASE_URL,   // optional per-feature override
  process.env.LLM_BASE_URL,           // app-wide oMLX base URL
  process.env.OLLAMA_BASE_URL         // legacy
);
const LLM_API_KEY  = process.env.LLM_API_KEY || '';
const NLQUERY_MODEL = process.env.NLQUERY_LLM_MODEL || process.env.OLLAMA_MODEL || 'gemma3:4b';
const NLQUERY_TIMEOUT_MS = parseInt(
  process.env.NLQUERY_LLM_TIMEOUT_MS || process.env.OLLAMA_TIMEOUT_MS || '30000', 10
);
// Default ON; set NLQUERY_ENABLED=0 (or false) to disable the endpoint entirely.
const NLQUERY_ENABLED  = !['0', 'false', 'no', 'off'].includes(
  String(process.env.NLQUERY_ENABLED ?? '1').toLowerCase()
);
// Read-only SQL safety validator + row cap live in their own module so they can
// be unit-tested in isolation (see db/sql-safety.js, test/sql-safety.test.js).
const { validateReadonlySql, NLQUERY_ROW_CAP } = require('./db/sql-safety');

// Schema description handed to the model. Kept curated (not the raw schema.sql) so
// the model only ever sees the user-data tables — never users/sessions/secrets.
const NLQUERY_SCHEMA_DOC = `
You are a PostgreSQL expert for a personal finance app. Tables (only these — never reference any others):

transactions(id, date TEXT 'YYYY-MM-DD', payee TEXT, category TEXT, amount NUMERIC, notes TEXT, source TEXT, person_id INTEGER)
  -- amount is NEGATIVE for expenses/spending, POSITIVE for income.
  -- person_id = people.id of whose transaction it is; NULL means Shared (the household).
people(id, name TEXT, active INTEGER)               -- the household members
budgets(id, category TEXT, amount NUMERIC)            -- monthly budget per category
subscriptions(id, name TEXT, amount NUMERIC, billing_cycle TEXT, next_due_date TEXT, category TEXT, payee TEXT, active INTEGER, person_id INTEGER)
reminders(id, title TEXT, due_date TEXT, amount NUMERIC, category TEXT, paid INTEGER, person_id INTEGER)
categories(id, name TEXT)
savings_contributions(id, goal_id INTEGER, person_id INTEGER, amount NUMERIC, date TEXT)

Conventions:
- Spending/expense totals use amount < 0; show them as ABS(amount) or SUM(ABS(amount)).
- Income uses amount > 0.
- Dates are TEXT in ISO 'YYYY-MM-DD'. Month: left(date, 7) = '2026-03'; year: left(date, 4) = '2026'.
  Relative ranges cast first: date::date >= current_date - interval '3 months'.
- Match text case-insensitively, e.g. lower(category) LIKE '%coffee%'.
- For a person's money, JOIN people p ON p.id = t.person_id and match lower(p.name); "shared" means person_id IS NULL.
- To split by person, GROUP BY person_id and LEFT JOIN people for the name (NULL name = Shared).
`.trim();

// Build the completion prompt: schema + question + strict output contract.
function buildNlQueryPrompt(question) {
  return `${NLQUERY_SCHEMA_DOC}

Translate the user's question into ONE read-only PostgreSQL SELECT statement.
Rules:
- Output ONLY the SQL — no prose, no code fences, no comments, no semicolon.
- Use a SELECT (or a WITH … SELECT). Never write, modify, or define anything.
- Prefer labelling output columns with clear aliases (e.g. SUM(ABS(amount)) AS total).
- Always include a LIMIT (max ${NLQUERY_ROW_CAP}).

Question: ${question}

SQL:`;
}

// Ask the model to summarise a result set in one short sentence. Best-effort:
// returns null on any failure so the endpoint still works without a summary.
async function summariseNlResult(question, columns, rows) {
  try {
    const sample = rows.slice(0, 20);
    const prompt = `A user asked: "${question}"
The SQL query returned these columns: ${columns.join(', ')}
and these rows (JSON): ${JSON.stringify(sample)}

Answer the user's question in ONE short, friendly sentence. Use $ for money amounts. Do not mention SQL.`;
    const data = await callLlmGenerate({ model: NLQUERY_MODEL, prompt });
    const text = String(data || '').trim();
    return text ? text.slice(0, 400) : null;
  } catch (_) {
    return null;
  }
}

// Call oMLX's /v1/chat/completions and return the raw text response. Times out
// (AbortController) so an unreachable/slow homelab box fails fast and cleanly.
async function callLlmGenerate({ model, prompt }) {
  return llmChat({
    baseUrl: LLM_BASE_URL,
    apiKey: LLM_API_KEY,
    model,
    prompt,
    temperature: 0,
    timeoutMs: NLQUERY_TIMEOUT_MS,
  });
}

app.get('/api/query/status', (req, res) => {
  res.json({ enabled: NLQUERY_ENABLED, model: NLQUERY_MODEL });
});

app.post('/api/query', async (req, res) => {
  if (!NLQUERY_ENABLED) {
    return res.status(503).json({ error: 'Natural-language query is disabled (NLQUERY_ENABLED=0).' });
  }
  const question = String(req.body?.question || '').trim();
  if (!question) return res.status(400).json({ error: 'A question is required' });
  if (question.length > 500) return res.status(400).json({ error: 'Question too long (max 500 chars)' });

  // 1) Ask the model to translate the question to SQL.
  let rawSql;
  try {
    rawSql = await callLlmGenerate({ model: NLQUERY_MODEL, prompt: buildNlQueryPrompt(question) });
  } catch (err) {
    console.error('[nlquery] oMLX call failed:', err.message);
    const unreachable = /abort|fetch failed|ECONNREFUSED|ENOTFOUND|timeout/i.test(err.message);
    return res.status(503).json({
      error: unreachable
        ? `Could not reach the local AI model at ${LLM_BASE_URL}. Is oMLX running?`
        : `AI model error: ${err.message}`
    });
  }

  // 2) Validate the generated SQL — fail closed on anything non-conforming.
  let sql;
  try {
    sql = validateReadonlySql(rawSql);
  } catch (err) {
    console.warn('[nlquery] rejected SQL:', err.message, '|', String(rawSql).slice(0, 200));
    return res.status(422).json({
      error: `The AI produced a query I won't run: ${err.message}`,
      sql: String(rawSql).slice(0, 500)
    });
  }

  // 3) Execute on the strictly READ-ONLY connection.
  let rows, columns;
  try {
    const result = await getReadonlyDb().readOnlyQuery(sql);
    rows = result.rows;
    columns = (result.fields || []).map(f => f.name);
    if (rows.length > NLQUERY_ROW_CAP) rows = rows.slice(0, NLQUERY_ROW_CAP);
  } catch (err) {
    console.warn('[nlquery] SQL execution failed:', err.message);
    return res.status(422).json({
      error: `The generated query failed to run: ${err.message}`,
      sql
    });
  }

  // 4) Best-effort one-line natural-language answer.
  const summary = await summariseNlResult(question, columns, rows);

  res.json({ sql, columns, rows, summary });
});

// ─── EXPORT ───────────────────────────────────────────────────────────────────

app.get('/api/export/csv', async (req, res) => {
  const { month } = req.query;
  // ?month=YYYY-MM and ?person=<id>|shared|me both optional.
  const conds = [], params = [];
  if (month) { conds.push("left(t.date, 7) = ?"); params.push(month); }
  const pf = await reqPersonFilter(req, 't.person_id');
  if (pf) { conds.push(pf.sql); params.push(...pf.params); }
  const rows = await db.prepare(
    `SELECT t.date, t.payee, t.category, t.amount, t.notes, p.name AS person
     FROM transactions t LEFT JOIN people p ON p.id = t.person_id
     ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY t.date DESC, t.id DESC`
  ).all(...params);

  const escape = v => {
    if (v == null) return '';
    // Numbers (amounts) are data, not formulas: a leading '-' must survive or
    // the file doesn't re-import (it came out as '-118.4 before).
    if (typeof v === 'number') return String(v);
    let s = String(v);
    // SECURITY: defang spreadsheet formula injection. A field beginning with
    // = + - @ (or tab/CR) is interpreted as a formula by Excel/Sheets when the
    // exported CSV is opened, so prefix those with a single quote to neutralise.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const header = 'Date,Payee,Category,Amount,Notes,Person';
  const lines  = rows.map(r => [r.date, r.payee, r.category, r.amount, r.notes, r.person || 'Shared'].map(escape).join(','));
  const csv    = [header, ...lines].join('\r\n');

  const filename = month ? `transactions-${month}.csv` : 'transactions-all.csv';
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});

// ─── IMPORT ───────────────────────────────────────────────────────────────────

app.post('/api/import/csv', upload.single('csvfile'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  let content;
  try {
    content = fs.readFileSync(req.file.path, 'utf8');
  } catch (e) {
    return res.status(500).json({ error: 'Could not read file' });
  } finally {
    fs.unlink(req.file.path, () => {});
  }

  let records;
  try {
    records = parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      bom: true
    });
  } catch (e) {
    return res.status(400).json({ error: 'Invalid CSV: ' + e.message });
  }

  if (records.length === 0) return res.json({ imported: 0, skipped: 0, errors: [] });

  // Whose statement is this? A `person_id` form field applies to every row
  // (default: whoever is importing); a Person column, where present and naming
  // a known person or "Shared", wins per row. Rules can still reassign.
  const batch = await resolveRowPerson(req.body?.person_id);
  if (batch.error) return res.status(400).json({ error: batch.error });
  const batchPerson = batch.given ? batch.id : await mePersonId(req);
  const peopleByName = new Map((await db.prepare('SELECT id, name FROM people').all()).map(p => [p.name.toLowerCase(), p.id]));

  // Auto-detect column names (case-insensitive)
  const colMap = {};
  const firstRow = records[0];
  Object.keys(firstRow).forEach(col => {
    const lower = col.toLowerCase().trim();
    if (lower === 'date' || lower === 'transaction date') colMap.date = col;
    else if (lower === 'payee' || lower === 'description' || lower === 'merchant') colMap.payee = col;
    else if (lower === 'category') colMap.category = col;
    else if (lower === 'amount' || lower === 'transaction amount') colMap.amount = col;
    else if (lower === 'notes' || lower === 'memo' || lower === 'note') colMap.notes = col;
    else if (lower === 'person' || lower === 'owner' || lower === 'who') colMap.person = col;
  });

  if (!colMap.date || !colMap.amount) {
    return res.status(400).json({ error: 'CSV must have Date and Amount columns' });
  }

  let imported = 0, skipped = 0;
  const errors = [];

  const insertStmt = db.prepare(
    'INSERT INTO transactions (date, payee, category, amount, notes, source, person_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const checkStmt = db.prepare(
    'SELECT 1 FROM transactions WHERE date = ? AND lower(payee) = lower(?) AND amount = ? AND source = ?'
  );

  // Each row runs in its own savepoint (a nested transaction): Postgres aborts
  // the WHOLE transaction on any failed statement, so catching a bad row without
  // one would lose every other row at COMMIT.
  const importRow = db.transaction(async (row) => {
    // Parse date — handle MM/DD/YYYY and YYYY-MM-DD
    let rawDate = row[colMap.date];
    let isoDate;
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(rawDate)) {
      const [m, d, y] = rawDate.split('/');
      isoDate = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      isoDate = rawDate;
    } else {
      // Try Date.parse as fallback
      const parsed = new Date(rawDate);
      if (isNaN(parsed)) throw new Error(`Unrecognized date: ${rawDate}`);
      isoDate = parsed.toISOString().split('T')[0];
    }

    const rawAmount = row[colMap.amount].replace(/[$,\s]/g, '');
    const amount = parseFloat(rawAmount);
    if (isNaN(amount)) throw new Error(`Invalid amount: ${row[colMap.amount]}`);

    const category = colMap.category ? (row[colMap.category] || null) : null;

    // For income (positive) with no payee, use category name or 'Income'
    // For expenses with no payee, fall back to 'Unknown'
    const rawPayee = colMap.payee ? row[colMap.payee] : '';
    // Bank exports are ALL CAPS and inconsistently padded — reuse the
    // spelling already on file instead of starting a new payee group.
    const payee = await resolvePayee(db, rawPayee) ||
      (amount > 0 ? (category || 'Income') : 'Unknown');
    const notes = colMap.notes ? (row[colMap.notes] || null) : null;

    const exists = await checkStmt.get(isoDate, payee, amount, 'import');
    if (exists) return false;

    const resolved = await applyRules({ payee, amount, notes, category });
    let personId = resolved.person_id !== undefined ? resolved.person_id : batchPerson;
    const named = colMap.person ? String(row[colMap.person] || '').trim().toLowerCase() : '';
    if (named === 'shared') personId = null;
    else if (named && peopleByName.has(named)) personId = peopleByName.get(named);
    await insertStmt.run(isoDate, payee, resolved.category, amount, notes, 'import', personId);
    return true;
  });
  const doImport = db.transaction(async () => {
    for (const [i, row] of records.entries()) {
      try {
        if (await importRow(row)) imported++; else skipped++;
      } catch (e) {
        errors.push({ row: i + 2, error: e.message });
      }
    }
  });

  try {
    await doImport();
    // Rows imported before their merchant's best spelling appeared keep the
    // first-seen casing — one pass afterwards settles the whole file.
    await mergeLikePayees(db);
    res.json({ imported, skipped, errors });
  } catch (e) {
    res.status(500).json({ error: 'Import failed: ' + e.message });
  }
});

// ─── PEOPLE MIGRATION (once) ──────────────────────────────────────────────────
// Until people existed every entry was the first admin's, so on first boot:
// give each admin/member login a person, turn saved paychecks into people, hand
// income from someone else's paycheck payee to them, and give everything else
// (transactions, subscriptions, bills, money already in savings goals) to the
// first admin. Runs once (marker 'people_v1'); later NULLs mean "Shared" on purpose.
async function migratePeople() {
  if (await db.prepare("SELECT 1 FROM app_settings WHERE key = 'people_v1'").get()) return;
  await db.transaction(async () => {
    const logins = await db.prepare("SELECT id FROM users WHERE role IN ('admin', 'member') ORDER BY role = 'admin' DESC, id").all();
    for (const u of logins) await ensurePersonForUser(u.id);
    const owner = await ownerPersonId();
    await loadPaychecks(); // convert PR #67's free-text earners to people
    if (owner) {
      // Everything logged before the household existed is the owner's. History is
      // NOT re-assigned by paycheck payee: payees are often generic ("Income"),
      // and doing so once handed a year of the owner's pay to the spouse whose
      // first paycheck used the same payee (see repairPeopleV2).
      for (const t of ['transactions', 'subscriptions', 'reminders']) {
        await db.prepare(`UPDATE ${t} SET person_id = ? WHERE person_id IS NULL`).run(owner);
      }
      await db.prepare(`
        INSERT INTO savings_contributions (goal_id, person_id, amount, date)
        SELECT id, ?, saved_amount, left(created_at, 10) FROM savings_goals
        WHERE saved_amount > 0 AND id NOT IN (SELECT goal_id FROM savings_contributions)
      `).run(owner);
    }
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO app_settings (key, value) VALUES ('people_v1', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(now);
    // A fresh set-up never ran the old payee step, so there is nothing to repair.
    await db.prepare("INSERT INTO app_settings (key, value) VALUES ('people_v2', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(now);
  })();
  const n = (await db.prepare('SELECT COUNT(*) AS c FROM people').get()).c;
  console.log(`[people] household set up: ${n} person(s); existing entries assigned`);
}

// One-time repair for databases set up by the first household release (#68).
// It moved pre-household income to whoever had a saved paycheck with that payee;
// with a generic payee ("Income") that gave all of the owner's past pay to the
// other earner. Income from before set-up that is not the owner's goes back to
// the owner, except each person's newest such entry: in the household this
// shipped to, that was the other earner's first paycheck, logged just before
// the upgrade (confirmed by the owner). Entries added after set-up are untouched.
async function repairPeopleV2() {
  if (await db.prepare("SELECT 1 FROM app_settings WHERE key = 'people_v2'").get()) return;
  const setUp = (await db.prepare("SELECT value FROM app_settings WHERE key = 'people_v1'").get())?.value;
  const owner = setUp ? await ownerPersonId() : null;
  const when = setUp ? new Date(setUp) : null;
  let moved = 0;
  await db.transaction(async () => {
    if (owner && when && !isNaN(when)) {
      // transactions.created_at is sl_datetime() text: 'YYYY-MM-DD HH:MM:SS' UTC.
      const cutoff = when.toISOString().replace('T', ' ').slice(0, 19);
      const pre = "person_id = ? AND amount > 0 AND (created_at IS NULL OR created_at <= ?)";
      const others = (await db.prepare(
        `SELECT DISTINCT person_id FROM transactions
          WHERE person_id IS NOT NULL AND person_id != ? AND amount > 0 AND (created_at IS NULL OR created_at <= ?)`
      ).all(owner, cutoff)).map(r => r.person_id);
      for (const pid of others) {
        const keep = (await db.prepare(
          `SELECT id FROM transactions WHERE ${pre} ORDER BY created_at DESC, id DESC LIMIT 1`
        ).get(pid, cutoff)).id;
        moved += (await db.prepare(`UPDATE transactions SET person_id = ? WHERE ${pre} AND id != ?`)
          .run(owner, pid, cutoff, keep)).changes;
      }
    }
    await db.prepare("INSERT INTO app_settings (key, value) VALUES ('people_v2', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
      .run(new Date().toISOString());
  })();
  console.log(`[people] repair v2: ${moved} past income entr${moved === 1 ? 'y' : 'ies'} returned to the owner`);
}
// Last stop for errors from any route (including the async ones caught above):
// log it and answer 500 without leaking internals.
app.use((err, req, res, next) => {
  console.error(`[http] ${req.method} ${req.path} failed:`, err?.stack || err);
  if (res.headersSent) return next(err);
  // Postgres rejecting a VALUE (class 22: malformed or out of range; NOT NULL,
  // which is also what a non-number amount becomes, see db/pg.js; CHECK) is the request's fault, not ours.
  if (/^(22...|23502|23514)$/.test(err?.code || '')) return res.status(400).json({ error: 'Invalid value' });
  const status = Number(err.status || err.statusCode) || 500;
  // 4xx come from middleware (bad JSON body, upload rejected) and say what was wrong.
  res.status(status).json({ error: status < 500 ? String(err.message || 'Bad request') : 'Internal server error' });
});

// ─── STARTUP ──────────────────────────────────────────────────────────────────
// Everything that needs the database runs here, in order, before the server
// starts listening: schema, one-time SQLite import, settings, data fix-ups,
// people migrations. Any failure exits so Docker restarts us rather than
// serving requests against a half-initialised database.

(async () => {
  try {
    await initDb();
    await migratePeople();
    await repairPeopleV2();
  } catch (err) {
    console.error('[startup] database initialisation failed:', err?.stack || err);
    process.exit(1);
  }

  const today = new Date().toISOString().split('T')[0];
  const overdue = await db.prepare(
    'SELECT COUNT(*) as cnt FROM reminders WHERE paid = 0 AND due_date < ?'
  ).get(today);
  if (overdue.cnt > 0) {
    console.log(`⚠️  You have ${overdue.cnt} overdue bill reminder(s)!`);
  }

  app.listen(PORT, () => {
    console.log(`Home Finance running at http://localhost:${PORT}`);
  });

  // ─── TEMPORAL WORKER (optional — skipped if server unreachable) ─────────────
  if (process.env.TEMPORAL_DISABLED === '1') {
    console.log('Temporal worker disabled (TEMPORAL_DISABLED=1).');
    return;
  }
  try {
    const { startWorker } = require('./temporal/worker');
    await startWorker({ db, sendPushToAll, sendPushExcept, applyRules, ocrReceiptText, splitByPerson });
    console.log('Temporal worker started and schedules registered.');
  } catch (err) {
    console.warn('Temporal worker not started — notifications will not fire.');
    console.warn('Reason:', err?.message || err);
    console.warn('To enable: start the temporal service (docker compose up temporal).');
  }
})();
