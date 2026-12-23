// Every SQL statement written in the app must compile on Postgres. SQLite
// accepted things Postgres rejects (bare columns next to aggregates, its date
// functions, INSERT OR REPLACE…), and those only fail when a route runs. This
// finds each db.prepare(...) / rdb.prepare(...) whose SQL is a literal or a
// template string in the source, fills ${…} holes with plausible SQL, and asks
// Postgres (PGlite, with the real schema) to PREPARE it: that parses, resolves
// every table/column/function and infers parameter types, without running it.
// Run with: node --test

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { freshDb } = require('./pg-helper');
const { toPgParams } = require('../db/pg');

const FILES = ['server.js', 'temporal/activities.js', 'lib/payee.js', 'lib/people.js', 'db/import-sqlite.js'];

// What a ${…} hole stands for, by its source text and the SQL just before it.
// A hole is a WHERE fragment, an `AND …` clause, a SET list, a table name or a
// number. Unknown holes fail the test so they get a rule here instead of being
// skipped silently.
function fillHole(expr, before) {
  const e = expr.trim();
  const afterWhere = /\bWHERE\s*$/i.test(before);
  const afterParen = /\(\s*$/.test(before);
  // cond ? 'A' : 'B' with literal branches → the non-empty one
  const tern = e.match(/\?\s*'([^']*)'\s*:\s*'([^']*)'$/);
  if (tern) return tern[1].length >= tern[2].length ? tern[1] : tern[2];
  if (/^(cur|prev)$/.test(e)) return "left(date, 10) > sl_date('-7 days')";
  if (/^where$/.test(e)) return afterWhere ? 'amount < 0' : ' WHERE amount < 0 ';
  if (/^base$/.test(e)) return 'amount < 0';
  if (/^conditions$/.test(e) && afterParen) return 'lower(category) LIKE ?';
  if (/^andP$/.test(e)) return ' AND person_id = ?';
  if (/^pre$/.test(e)) return 'person_id = ? AND amount > 0';
  if (/^(t|table)$/.test(e)) return 'transactions';
  if (/^(days|months|2 \* days|months - 1|keep)$/.test(e)) return '30';
  if (/^boundary$/.test(e)) return "sl_date('start of year')";
  if (/^setClauses$/.test(e) || /^cols\.map\(c => `\$\{c\} = \?`\)/.test(e)) return 'id = ?';
  if (/^cols\.map\(\(c\) => `"\$\{c\}"`\)/.test(e)) return '"id"';
  if (/^tuples/.test(e)) return '(?)';
  if (/^conditions$|conds|whereClause|^w$/.test(e)) return '';
  if (/pf\b|personWhere|\bmonth\b/.test(e)) return '';
  if (/placeholders|\.map\(\(\) => '\?'\)/.test(e)) return '?';
  return null;
}

// '…' + '…' with only string literals → the joined string; otherwise null.
function literalConcat(n) {
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const l = literalConcat(n.left), r = literalConcat(n.right);
    return l !== null && r !== null ? l + r : null;
  }
  return null;
}

// SQL assembled in a variable (`let sql = …; sql += …`) cannot be read off the
// call site: the fullest form each route can build is listed here instead.
const DYNAMIC = [
  ['server.js /api/savings', "SELECT * FROM savings_goals WHERE active = ? ORDER BY active DESC, created_at DESC"],
  ['server.js /api/subscriptions', "SELECT * FROM subscriptions WHERE active = ? AND person_id = ? ORDER BY next_due_date ASC"],
  ['server.js /api/reminders', "SELECT * FROM reminders WHERE 1=1 AND paid = ? AND due_date <= sl_date(? || ' days') AND person_id = ? ORDER BY due_date ASC"],
];

// Flatten a '+' chain; non-literal parts become holes.
function concatParts(n, src, parts = []) {
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    concatParts(n.left, src, parts); concatParts(n.right, src, parts);
  } else if (n.type === 'Literal' && typeof n.value === 'string') parts.push({ lit: n.value });
  else parts.push({ hole: src.slice(n.start, n.end) });
  return parts;
}

function collect() {
  const out = [];
  for (const rel of FILES) {
    const file = path.join(__dirname, '..', rel);
    const src = fs.readFileSync(file, 'utf8');
    const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true });
    // Top-level `const NAME = 'SQL…'`, for db.prepare(NAME).
    const consts = {};
    for (const st of ast.body) {
      if (st.type !== 'VariableDeclaration') continue;
      for (const d of st.declarations) {
        if (d.id.type === 'Identifier' && d.init && literalConcat(d.init) !== null) consts[d.id.name] = literalConcat(d.init);
      }
    }
    (function walk(n) {
      if (!n || typeof n.type !== 'string') return;
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' &&
          n.callee.property.name === 'prepare' && n.arguments.length) {
        const a = n.arguments[0];
        const where = `${rel}:${n.loc.start.line}`;
        const obj = n.callee.object;
        // db/import-sqlite.js reads the OLD SQLite file through `src`: not Postgres.
        if (obj.type === 'Identifier' && obj.name === 'src') { /* skip */ }
        else if (literalConcat(a) !== null) out.push({ where, sql: literalConcat(a) });
        else if (a.type === 'Identifier' && consts[a.name] !== undefined) out.push({ where, sql: consts[a.name] });
        else if (a.type === 'Identifier' && a.name === 'sql') { /* built in a variable: see DYNAMIC */ }
        else if (a.type === 'TemplateLiteral') {
          let sql = '', unknown = null;
          a.quasis.forEach((q, i) => {
            sql += q.value.cooked;
            if (i < a.expressions.length) {
              const text = src.slice(a.expressions[i].start, a.expressions[i].end);
              const fill = fillHole(text, sql);
              if (fill === null) unknown = text;
              sql += fill ?? '';
            }
          });
          out.push({ where, sql, unknown });
        } else if (a.type === 'BinaryExpression') {
          // 'SELECT * FROM transactions' + where + ' ORDER BY …'
          let sql = '', unknown = null;
          for (const part of concatParts(a, src)) {
            if (part.lit !== undefined) { sql += part.lit; continue; }
            const fill = fillHole(part.hole, sql);
            if (fill === null) unknown = part.hole;
            sql += fill ?? '';
          }
          out.push({ where, sql, unknown });
        } else {
          out.push({ where, sql: '', unknown: src.slice(a.start, a.end).slice(0, 60) });
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'loc') continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v.type === 'string') walk(v);
      }
    })(ast);
  }
  for (const [where, sql] of DYNAMIC) out.push({ where, sql });
  return out;
}

test('every SQL statement in the app compiles on Postgres', async () => {
  const db = await freshDb();
  // The NL-query endpoint's tables are read by finance_ro; the session table
  // comes from connect-pg-simple at runtime.
  await db.exec('CREATE TABLE IF NOT EXISTS session (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp(6) NOT NULL)');
  const stmts = collect();
  assert.ok(stmts.length > 150, `found only ${stmts.length} statements: is the scan broken?`);
  const failures = [];
  let n = 0;
  for (const { where, sql, unknown } of stmts) {
    if (unknown) { failures.push(`${where}: no fillHole rule for \${${unknown}}`); continue; }
    if (/^\s*$/.test(sql)) continue;
    // Compiles, but Postgres folds the name: row.txCount would be undefined.
    const folded = sql.match(/\bAS\s+([a-z_]*[A-Z]\w*[a-z]\w*)\s*(?:,|\bFROM\b|$)/);
    if (folded) failures.push(`${where}: alias ${folded[1]} needs double quotes to keep its case`);
    let text = toPgParams(sql).replace(/;\s*$/, '');
    if (/^\s*insert\s/i.test(text) && !/\breturning\b/i.test(text)) text += ' RETURNING *';
    try {
      await db.raw.exec(`PREPARE s${++n} AS ${text}`);
      await db.raw.exec(`DEALLOCATE s${n}`);
    } catch (e) {
      failures.push(`${where}: ${e.message}\n    ${text.replace(/\s+/g, ' ').slice(0, 220)}`);
    }
  }
  assert.deepEqual(failures, [], `\n${failures.join('\n')}`);
});
