// Unit tests for the read-only SQL safety validator (the highest-risk piece of
// the natural-language query feature). Run with: node --test
// No DB or server boot required — the validator is pure.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateReadonlySql, NLQUERY_ROW_CAP } = require('../db/sql-safety');

// ── Accepts legitimate reads ──────────────────────────────────────────────────

test('accepts a plain SELECT and enforces a LIMIT', () => {
  const out = validateReadonlySql('SELECT category, SUM(ABS(amount)) AS total FROM transactions WHERE amount < 0 GROUP BY category');
  assert.match(out, /^SELECT/i);
  assert.match(out, new RegExp(`LIMIT ${NLQUERY_ROW_CAP}$`));
});

test('keeps an existing LIMIT untouched', () => {
  const out = validateReadonlySql('SELECT * FROM transactions LIMIT 10');
  assert.equal(out, 'SELECT * FROM transactions LIMIT 10');
});

test('accepts a WITH ... SELECT (CTE)', () => {
  const out = validateReadonlySql(
    "WITH monthly AS (SELECT strftime('%Y-%m', date) m, SUM(amount) s FROM transactions GROUP BY m) SELECT * FROM monthly"
  );
  assert.match(out, /^WITH/i);
  assert.match(out, /LIMIT/i);
});

test('strips ```sql code fences and a trailing semicolon', () => {
  const out = validateReadonlySql('```sql\nSELECT 1 AS one;\n```');
  assert.equal(out, 'SELECT 1 AS one LIMIT ' + NLQUERY_ROW_CAP);
});

test('is case-insensitive about the SELECT keyword', () => {
  const out = validateReadonlySql('select payee from transactions limit 5');
  assert.equal(out, 'select payee from transactions limit 5');
});

// ── Table allow-list: must not reach secret/PII/internal tables ────────────────
// Regression for the security finding: the read-only handle can physically see the
// whole DB (app_settings.session_secret, sessions, users, push_subscriptions). A
// valid SELECT is not enough — the table must be on the allow-list.

test('rejects reading the users table (PII/credentials)', () => {
  assert.throws(() => validateReadonlySql('SELECT oidc_sub, email FROM users'), /not allowed|may only read/i);
});

test('rejects exfiltrating the session secret from app_settings', () => {
  assert.throws(() => validateReadonlySql("SELECT value FROM app_settings WHERE key = 'session_secret'"), /not allowed|may only read/i);
});

test('rejects reading the sessions store', () => {
  assert.throws(() => validateReadonlySql('SELECT * FROM sessions'), /not allowed|may only read/i);
});

test('rejects reading push_subscriptions', () => {
  assert.throws(() => validateReadonlySql('SELECT endpoint, p256dh, auth FROM push_subscriptions'), /not allowed|may only read/i);
});

test('rejects reading sqlite_master (schema enumeration)', () => {
  assert.throws(() => validateReadonlySql('SELECT name, sql FROM sqlite_master'), /not allowed|may only read/i);
});

test('rejects a secret table smuggled via a comma join', () => {
  assert.throws(() => validateReadonlySql('SELECT * FROM transactions, users'), /not allowed|may only read/i);
});

test('rejects a double-quoted identifier referencing a secret table', () => {
  assert.throws(() => validateReadonlySql('SELECT * FROM "users"'), /not allowed|may only read/i);
});

test('rejects an unknown table even if not on the denylist', () => {
  assert.throws(() => validateReadonlySql('SELECT * FROM secrets_vault'), /may only read/i);
});

// ── Allow-list must NOT over-reject legitimate finance queries ─────────────────

test('accepts a JOIN across two allowed tables', () => {
  const out = validateReadonlySql(
    'SELECT t.payee, b.amount FROM transactions t JOIN budgets b ON lower(t.category) = lower(b.category)'
  );
  assert.match(out, /^SELECT/i);
});

test('accepts a CTE and its self-reference', () => {
  const out = validateReadonlySql(
    'WITH top AS (SELECT payee, SUM(ABS(amount)) s FROM transactions GROUP BY payee) SELECT * FROM top ORDER BY s DESC'
  );
  assert.match(out, /LIMIT/i);
});

test('does not flag the word "users" inside a string literal', () => {
  const out = validateReadonlySql("SELECT payee FROM transactions WHERE notes = 'former users club'");
  assert.match(out, /^SELECT/i);
  assert.match(out, /LIMIT/i);
});

// Regression (bug-NNN): gemma3:4b wraps output in ```sqlite (not ```sql), and the
// old stripper left "ite\nSELECT…" → falsely "not a SELECT". Any language tag must
// be stripped, with or without the closing fence.
test('strips a ```sqlite fence (any language tag)', () => {
  const out = validateReadonlySql('```sqlite\nSELECT category FROM transactions\n```');
  assert.equal(out, 'SELECT category FROM transactions LIMIT ' + NLQUERY_ROW_CAP);
});

test('strips an opening fence even when the closing fence is missing', () => {
  const out = validateReadonlySql('```sqlite\n\nSELECT 1 AS one');
  assert.equal(out, 'SELECT 1 AS one LIMIT ' + NLQUERY_ROW_CAP);
});

test('extracts SQL from a fenced block surrounded by prose', () => {
  const out = validateReadonlySql('Sure!\n```sql\nSELECT 1 AS one\n```\nHope that helps.');
  assert.equal(out, 'SELECT 1 AS one LIMIT ' + NLQUERY_ROW_CAP);
});

// ── Rejects writes / DDL / side effects ───────────────────────────────────────

const REJECTS = {
  'INSERT': "INSERT INTO transactions (payee, amount) VALUES ('x', -5)",
  'UPDATE': "UPDATE transactions SET amount = 0 WHERE id = 1",
  'DELETE': 'DELETE FROM transactions',
  'DROP': 'DROP TABLE transactions',
  'ALTER': 'ALTER TABLE transactions ADD COLUMN hacked TEXT',
  'CREATE': 'CREATE TABLE evil (x)',
  'REPLACE': "REPLACE INTO categories (name) VALUES ('x')",
  'ATTACH': "ATTACH DATABASE 'other.db' AS o",
  'PRAGMA': 'PRAGMA table_info(users)',
  'VACUUM': 'VACUUM',
  'trigger': 'CREATE TRIGGER t AFTER INSERT ON transactions BEGIN SELECT 1; END'
};

for (const [label, sql] of Object.entries(REJECTS)) {
  test(`rejects ${label}`, () => {
    assert.throws(() => validateReadonlySql(sql));
  });
}

// ── Rejects multi-statement / injection shapes ────────────────────────────────

test('rejects a second statement after a SELECT', () => {
  assert.throws(
    () => validateReadonlySql('SELECT 1; DROP TABLE transactions'),
    /single statement/i
  );
});

test('rejects a stacked write hidden after a semicolon', () => {
  assert.throws(
    () => validateReadonlySql("SELECT * FROM transactions; DELETE FROM users;"),
    /single statement/i
  );
});

test('rejects SQL line comments', () => {
  assert.throws(() => validateReadonlySql('SELECT 1 -- DROP TABLE transactions'), /comment/i);
});

test('rejects SQL block comments', () => {
  assert.throws(() => validateReadonlySql('SELECT /* sneaky */ 1'), /comment/i);
});

test('rejects non-SELECT leading statement', () => {
  assert.throws(() => validateReadonlySql('EXPLAIN SELECT 1'), /SELECT/i);
});

test('rejects empty / non-string input', () => {
  assert.throws(() => validateReadonlySql(''));
  assert.throws(() => validateReadonlySql(null));
  assert.throws(() => validateReadonlySql(undefined));
});

// ── Table-valued PRAGMA functions (prompt-injection red team, 2026-10) ────────

test('rejects pragma_* table-valued functions smuggled in via a comma join', () => {
  for (const q of [
    'SELECT * FROM transactions, pragma_database_list',
    "SELECT name FROM transactions, pragma_table_info('users')",
    'SELECT * FROM pragma_table_list',
  ]) {
    assert.throws(() => validateReadonlySql(q), /not allowed|may only read/, q);
  }
});

test('household people: per-person questions may join people, but never users', () => {
  const out = validateReadonlySql(
    "SELECT p.name, SUM(t.amount) FROM transactions t LEFT JOIN people p ON p.id = t.person_id WHERE t.amount > 0 GROUP BY t.person_id"
  );
  assert.match(out, /^SELECT/i);
  assert.ok(validateReadonlySql('SELECT person_id, SUM(amount) FROM savings_contributions GROUP BY person_id'));
  assert.throws(() => validateReadonlySql(
    'SELECT u.email FROM people p JOIN users u ON u.id = p.user_id'
  ), /not allowed|may only read/i);
});

// ── Postgres specifics ────────────────────────────────────────────────────────

test('EXTRACT(… FROM date) is a function, not a table read', () => {
  assert.match(validateReadonlySql("SELECT EXTRACT(YEAR FROM date::date) AS y, SUM(amount) FROM transactions GROUP BY y"), /LIMIT/);
  assert.throws(() => validateReadonlySql('SELECT EXTRACT(YEAR FROM created_at::date) FROM users'), /not allowed/);
  assert.throws(() => validateReadonlySql('SELECT EXTRACT(YEAR FROM date::date) FROM session_log'), /only read these tables/);
});

test('words like "call" are fine inside a string, not as SQL', () => {
  assert.ok(validateReadonlySql("SELECT * FROM transactions WHERE lower(payee) LIKE '%call%' OR payee = 'set'"));
  assert.throws(() => validateReadonlySql('SELECT 1 FROM transactions, LOCK'), /LOCK/);
});

test('quoting that could hide something from the scan is refused', () => {
  for (const q of [
    `SELECT U&"\\0073et\\005fconfig"('statement_timeout','0',false)`,
    "SELECT $$'$$, value FROM app_settings WHERE key = $$'$$",
    "SELECT E'\\'', value FROM app_settings WHERE '' = E'\\''",
    "SELECT U&'\\0061' FROM transactions",
  ]) assert.throws(() => validateReadonlySql(q), /quoting|not allowed/, q);
  assert.ok(validateReadonlySql("SELECT * FROM transactions WHERE notes LIKE '%$5%'"));
});

test('server-side functions that run a query or change settings are refused', () => {
  for (const f of ["query_to_xml('select 1',true,true,'')", 'pg_sleep(9)', "set_config('a','b',false)", "current_setting('a')", "dblink('x','y')"]) {
    assert.throws(() => validateReadonlySql(`SELECT ${f} FROM transactions`), /not allowed/, f);
  }
});
