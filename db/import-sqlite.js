'use strict';
// One-time copy of the pre-Postgres SQLite database (data/finance.db) into the
// Postgres `finance` database, on the first boot after the move.
//
// Runs only when ALL of these hold, so it can never double-import or overwrite:
//   * the SQLite file exists,
//   * app_settings has no 'sqlite_imported' marker,
//   * every table it copies into is still empty.
// Everything happens in ONE transaction: rows are copied with their original
// ids (in foreign-key order), identity sequences are moved past them, then row
// counts and the transactions' SUM(amount) are checked against the source. Any
// mismatch throws, the transaction rolls back and startup fails, leaving
// Postgres empty and the SQLite file untouched. The file is never modified or
// deleted: it stays as the rollback copy.

const fs = require('fs');
const { cleanRow } = require('./check-sqlite');

// Foreign-key order: parents before children. `sessions` (the old session
// store) is deliberately left behind: everyone signs in once more.
const TABLES = [
  'users', 'people', 'transactions', 'subscriptions', 'reminders', 'app_settings',
  'budgets', 'categories', 'push_subscriptions', 'rules', 'savings_goals',
  'savings_contributions',
];

// Nullable references. Old SQLite rows could point at a row that no longer
// exists (columns added by ALTER TABLE were not always enforced); Postgres
// would reject those, so they become NULL ("Shared" / no login) and are counted.
const NULLABLE_REFS = [
  ['people', 'user_id', 'users'],
  ['transactions', 'person_id', 'people'],
  ['subscriptions', 'person_id', 'people'],
  ['reminders', 'person_id', 'people'],
  ['savings_contributions', 'person_id', 'people'],
];

const BATCH_ROWS = 500;

async function pgColumns(db, table) {
  const rows = await db.prepare(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?"
  ).all(table);
  return new Set(rows.map((r) => r.column_name));
}

async function importFromSqlite(db, sqlitePath, { log = console.log } = {}) {
  if (!fs.existsSync(sqlitePath)) return null;
  if (await db.prepare("SELECT 1 FROM app_settings WHERE key = 'sqlite_imported'").get()) return null;

  for (const t of TABLES) {
    if (await db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get()) {
      log(`[import] Postgres table ${t} already has rows and there is no import marker: not importing ${sqlitePath}`);
      return null;
    }
  }

  const Database = require('better-sqlite3');
  const src = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    const present = new Set(
      src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    const counts = {};
    const fixed = {};
    const problems = [];

    const run = db.transaction(async () => {
      const ids = {}; // table → Set of ids copied, for the reference checks
      for (const table of TABLES) {
        counts[table] = 0;
        if (!present.has(table)) continue;

        const target = await pgColumns(db, table);
        const srcCols = src.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
        const cols = srcCols.filter((c) => target.has(c));
        const dropped = srcCols.filter((c) => !target.has(c));
        if (dropped.length) log(`[import] ${table}: not copying retired column(s) ${dropped.join(', ')}`);

        let rows = src.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM ${table}`).all();

        // Values Postgres cannot hold: cleaned where that is safe, otherwise
        // the import stops and says which rows (see db/check-sqlite.js).
        for (const r of rows) cleanRow(table, r, fixed, problems);
        if (problems.length) {
          throw new Error(`cannot import ${problems.length} value(s) from the SQLite file, fix them there: ${problems.slice(0, 20).join('; ')}`);
        }

        // Orphaned references → NULL (nullable ones) or dropped (contributions
        // whose goal is gone, which ON DELETE CASCADE would have removed).
        for (const [t, col, parent] of NULLABLE_REFS) {
          if (t !== table || !cols.includes(col)) continue;
          for (const r of rows) {
            if (r[col] != null && !(ids[parent] && ids[parent].has(r[col]))) {
              r[col] = null;
              fixed[`${table}.${col}`] = (fixed[`${table}.${col}`] || 0) + 1;
            }
          }
        }
        if (table === 'savings_contributions') {
          const before = rows.length;
          rows = rows.filter((r) => ids.savings_goals && ids.savings_goals.has(r.goal_id));
          if (rows.length !== before) fixed['savings_contributions.orphan_rows_dropped'] = before - rows.length;
        }

        for (let i = 0; i < rows.length; i += BATCH_ROWS) {
          const batch = rows.slice(i, i + BATCH_ROWS);
          const params = [];
          const tuples = batch.map((r) => {
            const marks = cols.map((c) => { params.push(r[c] === undefined ? null : r[c]); return '?'; });
            return `(${marks.join(', ')})`;
          });
          // RETURNING 1 keeps the adapter from adding RETURNING * on a big batch.
          await db.prepare(
            `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES ${tuples.join(', ')} RETURNING 1`
          ).run(...params);
        }
        counts[table] = rows.length;
        if (cols.includes('id')) ids[table] = new Set(rows.map((r) => r.id));

        // Next generated id continues after the highest copied one.
        if (cols.includes('id') && rows.length) {
          await db.prepare(
            `SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT MAX(id) FROM ${table}))`
          ).get();
        }
      }

      // Verify against the source before committing.
      for (const table of TABLES) {
        const got = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;
        if (got !== counts[table]) throw new Error(`import check failed: ${table} has ${got} rows, expected ${counts[table]}`);
      }
      if (present.has('transactions')) {
        const want = src.prepare('SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n FROM transactions').get();
        const got = await db.prepare('SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n FROM transactions').get();
        if (got.n !== want.n || Math.abs(got.s - want.s) > 0.005) {
          throw new Error(`import check failed: transactions sum ${got.s} over ${got.n} rows, expected ${want.s} over ${want.n}`);
        }
      }

      await db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(
        'sqlite_imported',
        JSON.stringify({ at: new Date().toISOString(), counts, fixed })
      );
    });
    await run();

    if (Object.keys(fixed).length) log(`[import] repaired on the way in: ${JSON.stringify(fixed)}`);
    return { counts, fixed };
  } finally {
    src.close();
  }
}

module.exports = { importFromSqlite, TABLES };
