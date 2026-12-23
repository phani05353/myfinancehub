-- The SQLite schema used before the move to Postgres. No longer applied by the
-- app: test/pg-adapter.test.js builds an old database from it to test the import.
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS transactions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    date        TEXT    NOT NULL,
    payee       TEXT    NOT NULL,
    category    TEXT,
    amount      REAL    NOT NULL,
    notes       TEXT,
    source      TEXT    DEFAULT 'manual',
    created_at  TEXT    DEFAULT (datetime('now')),
    updated_at  TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS subscriptions (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    amount          REAL    NOT NULL,
    billing_cycle   TEXT    NOT NULL,
    next_due_date   TEXT    NOT NULL,
    category        TEXT,
    payee           TEXT,
    notes           TEXT,
    active          INTEGER DEFAULT 1,
    created_at      TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reminders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT    NOT NULL,
    due_date    TEXT    NOT NULL,
    amount      REAL,
    category    TEXT,
    recurring   INTEGER DEFAULT 0,
    recur_days  INTEGER,
    paid        INTEGER DEFAULT 0,
    paid_date   TEXT,
    notes       TEXT,
    created_at  TEXT    DEFAULT (datetime('now'))
);

-- Users are provisioned via Authentik OIDC (see server.js). `oidc_sub` is the
-- Authentik subject claim; `email`/`username` come from the OIDC claims. There is
-- no local password auth — login is delegated entirely to Authentik. (`role` and
-- `display_name` are added by ALTER-based migrations in server.js.)
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL COLLATE NOCASE,
    email         TEXT,
    oidc_sub      TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    category   TEXT UNIQUE NOT NULL COLLATE NOCASE,
    amount     REAL NOT NULL CHECK(amount > 0),
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER,
    endpoint    TEXT    UNIQUE NOT NULL,
    p256dh      TEXT    NOT NULL,
    auth        TEXT    NOT NULL,
    user_agent  TEXT,
    created_at  TEXT    DEFAULT (datetime('now')),
    last_seen   TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rules (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    condition_field TEXT    NOT NULL,   -- 'payee' | 'notes' | 'amount'
    condition_op    TEXT    NOT NULL,   -- 'contains' | 'equals' | 'starts_with' | 'gt' | 'lt' | 'gte' | 'lte'
    condition_value TEXT    NOT NULL,
    action_type     TEXT    NOT NULL,   -- 'set_category'
    action_value    TEXT    NOT NULL,
    priority        INTEGER NOT NULL DEFAULT 0,
    enabled         INTEGER NOT NULL DEFAULT 1,
    created_at      TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS savings_goals (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL,
    target_amount REAL    NOT NULL CHECK(target_amount > 0),
    saved_amount  REAL    NOT NULL DEFAULT 0,
    target_date   TEXT,
    notes         TEXT,
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT    DEFAULT (datetime('now')),
    updated_at    TEXT    DEFAULT (datetime('now'))
);

-- Household members. A transaction/subscription/reminder/contribution's
-- person_id points here; NULL means "Shared" (the household as a whole).
-- user_id links a person to their login, so their entries default to them.
CREATE TABLE IF NOT EXISTS people (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    UNIQUE NOT NULL COLLATE NOCASE,
    color       TEXT    NOT NULL,
    user_id     INTEGER UNIQUE REFERENCES users(id),
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT    DEFAULT (datetime('now'))
);

-- Who put money into (or took it out of) a savings goal. saved_amount on the
-- goal stays the running total; these rows explain it per person.
CREATE TABLE IF NOT EXISTS savings_contributions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id     INTEGER NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
    person_id   INTEGER REFERENCES people(id),
    amount      REAL    NOT NULL,
    date        TEXT    NOT NULL,
    created_at  TEXT    DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_date     ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_transactions_payee    ON transactions(payee);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category);
CREATE INDEX IF NOT EXISTS idx_reminders_due_date    ON reminders(due_date);
CREATE INDEX IF NOT EXISTS idx_subscriptions_due     ON subscriptions(next_due_date);
CREATE INDEX IF NOT EXISTS idx_savings_goals_active   ON savings_goals(active);
CREATE INDEX IF NOT EXISTS idx_contributions_goal     ON savings_contributions(goal_id);
