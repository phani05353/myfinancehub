// The Postgres adapter (db/pg.js) and the one-time SQLite import
// (db/import-sqlite.js), against in-process Postgres (PGlite). Run with: node --test
// Amounts are made up: this repo is public.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { toPgParams } = require('../db/pg');
const { importFromSqlite } = require('../db/import-sqlite');
const { NUMBER_COLUMNS, cleanRow } = require('../db/check-sqlite');
const { personFilter } = require('../lib/people');
const { freshDb } = require('./pg-helper');

// ── placeholders ──────────────────────────────────────────────────────────────

test('? becomes $n, but not inside quotes or comments', () => {
  assert.equal(toPgParams('SELECT * FROM t WHERE a = ? AND b = ?'), 'SELECT * FROM t WHERE a = $1 AND b = $2');
  assert.equal(toPgParams("SELECT '?' AS q, \"a?\" FROM t WHERE x = ?"), "SELECT '?' AS q, \"a?\" FROM t WHERE x = $1");
  assert.equal(toPgParams('SELECT 1 -- why?\nWHERE a = ?'), 'SELECT 1 -- why?\nWHERE a = $1');
});

// ── adapter ───────────────────────────────────────────────────────────────────

test('run() reports the new id and the rows changed; numbers come back as numbers', async () => {
  const db = await freshDb();
  const r = await db.prepare("INSERT INTO transactions (date, payee, amount) VALUES (?, ?, ?)").run('2026-01-02', 'Cafe', -4.5);
  assert.equal(r.lastInsertRowid, 1);
  assert.equal(r.changes, 1);
  const row = await db.prepare('SELECT SUM(amount) AS s, COUNT(*) AS n FROM transactions').get();
  assert.equal(row.s, -4.5);
  assert.equal(row.n, 1);
  assert.equal((await db.prepare('UPDATE transactions SET payee = ? WHERE id = ?').run('Café', 99)).changes, 0);
});

test('undefined parameters are sent as NULL', async () => {
  const db = await freshDb();
  await db.prepare('INSERT INTO transactions (date, payee, amount, notes) VALUES (?, ?, ?, ?)').run('2026-01-02', 'X', -1, undefined);
  assert.equal((await db.prepare('SELECT notes FROM transactions').get()).notes, null);
});

test('an amount that is not a number is refused, never stored as NaN', async () => {
  const db = await freshDb();
  const add = (amount) => db.prepare("INSERT INTO transactions (date, payee, amount) VALUES ('2026-01-02', 'X', ?)").run(amount);
  for (const bad of [NaN, Infinity, parseFloat(''), 'NaN', '-Infinity']) await assert.rejects(add(bad), /violates/);
  await assert.rejects(db.prepare("INSERT INTO budgets (category, amount) VALUES ('F', ?)").run(NaN), /violates/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM transactions').get()).n, 0);
});

test('every person filter is valid SQL, including the ones that match nothing', async () => {
  const db = await freshDb();
  await db.prepare("INSERT INTO transactions (date, payee, amount) VALUES ('2026-01-02', 'X', -1)").run();
  for (const [raw, n] of [['shared', 1], ['2', 0], ['me', 0], ['zzz', 0]]) {
    const f = personFilter(raw);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE amount < 0 AND ${f.sql}`).get(...f.params)).n, n, raw);
  }
});

test('one malformed date does not break the day-of-month charts', async () => {
  const db = await freshDb();
  const r = await db.prepare("SELECT sl_day('2026-01-05') AS a, sl_day('2026-1-5') AS b, sl_day('2026-01-05 10:00') AS c, sl_day('') AS d").get();
  assert.deepEqual(r, { a: 5, b: 0, c: 5, d: 0 });
});

test('a failing transaction rolls everything back, including helper calls', async () => {
  const db = await freshDb();
  const insert = () => db.prepare("INSERT INTO categories (name) VALUES ('Food')").run();
  await assert.rejects(db.transaction(async () => {
    await insert();
    await db.prepare("INSERT INTO categories (name) VALUES ('FOOD')").run(); // citext UNIQUE: duplicate
  })());
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM categories').get()).n, 0);
});

test('a nested transaction is a savepoint: its failure keeps the outer work', async () => {
  const db = await freshDb();
  const add = db.transaction(async (name) => db.prepare('INSERT INTO categories (name) VALUES (?)').run(name));
  const failed = [];
  await db.transaction(async () => {
    for (const n of ['Food', 'FOOD', 'Rent']) await add(n).catch(() => failed.push(n));
  })();
  assert.deepEqual(failed, ['FOOD']);
  assert.deepEqual((await db.prepare('SELECT name FROM categories ORDER BY id').all()).map(r => r.name), ['Food', 'Rent']);
});

test('SQLite-style date helpers', async () => {
  const db = await freshDb();
  const r = await db.prepare(
    "SELECT sl_date() AS today, sl_date('start of month') AS som, sl_date('start of year', '+1 month') AS feb, sl_date(NULL) AS nul"
  ).get();
  const now = new Date().toISOString();
  assert.equal(r.today, now.slice(0, 10));
  assert.equal(r.som, `${now.slice(0, 7)}-01`);
  assert.equal(r.feb, `${now.slice(0, 4)}-02-01`);
  assert.equal(r.nul, null);
  assert.match((await db.prepare('SELECT sl_datetime() AS t').get()).t, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('a receipt keeps the category and person its rules assign (async applyRules)', async () => {
  const db = await freshDb();
  await db.prepare("INSERT INTO people (name, color) VALUES ('A', '#111111')").run();
  const acts = require('../temporal/activities')({
    db, sendPushToAll: async () => {}, sendPushExcept: async () => {}, ocrReceiptText: async () => '',
    applyRules: async () => ({ category: 'Coffee', person_id: 1 }),
  });
  const row = await acts.createTransactionFromReceipt({
    extracted: { merchant: 'Cafe', total: 4.5, date: new Date().toISOString().slice(0, 10), items: [] }, receiptFile: 'r.jpg',
  });
  assert.equal(row.category, 'Coffee');
  assert.equal(row.person_id, 1);
  assert.equal(row.needs_review, 1);
});

// ── SQLite import ─────────────────────────────────────────────────────────────

function oldSqlite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfh-import-'));
  const file = path.join(dir, 'finance.db');
  const s = new Database(file);
  s.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  // The columns the old server added at boot, on top of schema.sql.
  for (const sql of [
    "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'",
    'ALTER TABLE users ADD COLUMN display_name TEXT',
    'ALTER TABLE transactions ADD COLUMN receipt_path TEXT',
    'ALTER TABLE transactions ADD COLUMN needs_review INTEGER DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN person_id INTEGER',
    'ALTER TABLE subscriptions ADD COLUMN person_id INTEGER REFERENCES people(id)',
    'ALTER TABLE reminders ADD COLUMN person_id INTEGER REFERENCES people(id)',
  ]) { try { s.exec(sql); } catch (_) { /* already in schema.sql */ } }
  s.exec(`
    INSERT INTO users (id, username, role) VALUES (3, 'owner', 'admin');
    INSERT INTO people (id, name, color, user_id) VALUES (5, 'Owner', '#123456', 3);
    INSERT INTO transactions (id, date, payee, amount, person_id) VALUES
      (10, '2026-01-02', 'Cafe', -4.25, 5),
      (11, '2026-01-03', 'Pay', 100.10, 77);
    INSERT INTO app_settings (key, value) VALUES ('session_secret', 'abc');
    INSERT INTO savings_goals (id, name, target_amount, saved_amount) VALUES (2, 'Trip', 500, 20);
    INSERT INTO savings_contributions (goal_id, person_id, amount, date) VALUES (2, 5, 20, '2026-01-04');
  `);
  s.close();
  return file;
}

test('imports every row once, keeps ids, repairs dangling references', async () => {
  const db = await freshDb();
  const file = oldSqlite();

  const out = await importFromSqlite(db, file, { log: () => {} });
  assert.equal(out.counts.transactions, 2);
  assert.equal(out.counts.people, 1);
  assert.equal(out.fixed['transactions.person_id'], 1); // person 77 never existed

  const tx = await db.prepare('SELECT id, amount, person_id FROM transactions ORDER BY id').all();
  assert.deepEqual(tx, [{ id: 10, amount: -4.25, person_id: 5 }, { id: 11, amount: 100.1, person_id: null }]);

  // New rows continue after the copied ids.
  const next = await db.prepare("INSERT INTO transactions (date, payee, amount) VALUES ('2026-02-01', 'X', -1)").run();
  assert.equal(next.lastInsertRowid, 12);

  // Marker set: a second boot does nothing.
  assert.equal(await importFromSqlite(db, file, { log: () => {} }), null);
});

test('odd values: blanks and NULs are cleaned, anything else stops the import naming the row', async () => {
  const file = oldSqlite();
  const s = new Database(file);
  s.exec("INSERT INTO reminders (id, title, due_date, amount, recur_days) VALUES (4, 'Bill', '2026-01-09', '', '')");
  s.prepare('UPDATE transactions SET notes = ? WHERE id = 10').run('a\0b');
  s.close();
  const db = await freshDb();
  const out = await importFromSqlite(db, file, { log: () => {} });
  assert.equal(out.fixed['reminders.amount blank to NULL'], 1);
  assert.deepEqual(await db.prepare('SELECT amount, recur_days FROM reminders').get(), { amount: null, recur_days: null });
  assert.equal((await db.prepare('SELECT notes FROM transactions WHERE id = 10').get()).notes, 'ab');

  const file2 = oldSqlite();
  const s2 = new Database(file2);
  s2.exec("UPDATE transactions SET amount = '1,200.00' WHERE id = 11");
  s2.close();
  const db2 = await freshDb();
  await assert.rejects(importFromSqlite(db2, file2, { log: () => {} }), (e) => /transactions\.amount, row id 11/.test(e.message) && !e.message.includes('1,200'));
  assert.equal((await db2.prepare('SELECT COUNT(*) AS n FROM users').get()).n, 0); // all or nothing
});

test('the SQLite check knows every number column of the schema', async () => {
  const db = await freshDb();
  const rows = await db.prepare(`SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n
    FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('integer', 'numeric')`).all();
  const actual = {};
  for (const r of rows) (actual[r.t] ||= {})[r.c] = [r.d, r.n === 'YES'];
  assert.deepEqual(NUMBER_COLUMNS, actual);
  const problems = [];
  cleanRow('reminders', { id: 1, recur_days: 7.5 }, {}, problems);
  assert.equal(problems.length, 1);
});

test('never imports into a database that already has data', async () => {
  const db = await freshDb();
  await db.prepare("INSERT INTO categories (name) VALUES ('Food')").run();
  const logs = [];
  assert.equal(await importFromSqlite(db, oldSqlite(), { log: (m) => logs.push(m) }), null);
  assert.match(logs.join('\n'), /already has rows/);
});

test('no SQLite file: nothing to do', async () => {
  const db = await freshDb();
  assert.equal(await importFromSqlite(db, path.join(os.tmpdir(), 'nope-does-not-exist.db')), null);
});
