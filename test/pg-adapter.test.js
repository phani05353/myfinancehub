// The Postgres adapter (db/pg.js), against in-process Postgres (PGlite).
// Run with: node --test
// Amounts are made up: this repo is public.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toPgParams } = require('../db/pg');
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
