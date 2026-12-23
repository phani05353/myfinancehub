'use strict';
// SQLite let any value into any column; Postgres does not. This knows what the
// number columns of the old database may hold, cleans what is safe to clean and
// lists the rest, so a bad value is found BEFORE the switch instead of as a
// crash after it. Used in two places:
//   * db/import-sqlite.js cleans every row with cleanRow() on the way in;
//   * the deploy runs this file inside the still-running old container, before
//     anything is stopped:
//       docker exec -i home-finance node - /app/data/finance.db < db/check-sqlite.js
// Reads only. Prints table, column and row id, never the value itself: the
// deploy log of a public repo is public.

// column → [kind, nullable]. test/pg-adapter.test.js checks this against
// schema.pg.sql, so a new number column cannot be forgotten here.
const NUMBER_COLUMNS = {
  users: { id: ['integer', false] },
  people: { id: ['integer', false], user_id: ['integer', true], active: ['integer', false] },
  transactions: { id: ['integer', false], amount: ['numeric', false], needs_review: ['integer', true], person_id: ['integer', true] },
  subscriptions: { id: ['integer', false], amount: ['numeric', false], active: ['integer', true], person_id: ['integer', true] },
  reminders: { id: ['integer', false], amount: ['numeric', true], recurring: ['integer', true], recur_days: ['integer', true], paid: ['integer', true], person_id: ['integer', true] },
  budgets: { id: ['integer', false], amount: ['numeric', false] },
  categories: { id: ['integer', false] },
  push_subscriptions: { id: ['integer', false], user_id: ['integer', true] },
  rules: { id: ['integer', false], priority: ['integer', false], enabled: ['integer', false] },
  savings_goals: { id: ['integer', false], target_amount: ['numeric', false], saved_amount: ['numeric', false], active: ['integer', false] },
  savings_contributions: { id: ['integer', false], goal_id: ['integer', false], person_id: ['integer', true], amount: ['numeric', false] },
};

// Clean `row` in place. `fixed` counts what was changed; `problems` collects
// what no rule covers (the import refuses to run if there are any).
function cleanRow(table, row, fixed, problems) {
  const numbers = NUMBER_COLUMNS[table] || {};
  const count = (k) => { fixed[k] = (fixed[k] || 0) + 1; };
  for (const col of Object.keys(row)) {
    const v = row[col];
    if (v === null || v === undefined) continue;
    if (!numbers[col]) {
      // Postgres text cannot hold a NUL character.
      if (typeof v === 'string' && v.includes('\0')) { row[col] = v.split('\0').join(''); count(`${table}.${col} NUL removed`); }
      continue;
    }
    const [kind, nullable] = numbers[col];
    if (typeof v === 'string' && v.trim() === '' && nullable) { row[col] = null; count(`${table}.${col} blank to NULL`); continue; }
    const ok = typeof v === 'number' && Number.isFinite(v) &&
      (kind === 'numeric' || (Number.isInteger(v) && Math.abs(v) <= 2147483647));
    if (!ok) problems.push(`${table}.${col}, row id ${row.id}: ${typeof v === 'number' ? 'number out of range or not whole' : `${typeof v} instead of a number`}`);
  }
  return row;
}

module.exports = { NUMBER_COLUMNS, cleanRow };

// `node - <file>` (piped in) or `node db/check-sqlite.js <file>`.
if (process.argv[1] === '-' || require.main === module) {
  const Database = require('better-sqlite3');
  const src = new Database(process.argv[2], { readonly: true, fileMustExist: true });
  const fixed = {}, problems = [];
  let rows = 0;
  const present = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  for (const table of [...Object.keys(NUMBER_COLUMNS), 'app_settings']) {
    if (!present.has(table)) continue;
    for (const row of src.prepare(`SELECT * FROM ${table}`).all()) { rows++; cleanRow(table, row, fixed, problems); }
  }
  src.close();
  console.log(`checked ${rows} rows; cleaned on import: ${JSON.stringify(fixed)}`);
  if (problems.length) {
    console.log(`${problems.length} value(s) the import cannot take:\n  ${problems.slice(0, 50).join('\n  ')}`);
    process.exit(1);
  }
}
