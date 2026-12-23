'use strict';
// Postgres access for MyFinanceHub, shaped like the better-sqlite3 API it
// replaced so the call sites stay recognisable — but every call is ASYNC:
//
//   await db.prepare(sql).get(...params)   → first row or undefined
//   await db.prepare(sql).all(...params)   → array of rows
//   await db.prepare(sql).run(...params)   → { changes, lastInsertRowid }
//   await db.exec(sql)                     → run a multi-statement script
//   const tx = db.transaction(async (...a) => { ... }); await tx(...args)
//
// SQL keeps `?` placeholders; they are rewritten to $1..$n here (a `?` inside a
// quoted string literal is left alone). An INSERT without its own RETURNING gets
// `RETURNING *` so `.lastInsertRowid` (the new row's id) keeps working.
//
// Transactions: inside a db.transaction() callback every db call — including
// ones made by helpers that use the shared `db` — runs on the transaction's own
// connection (tracked with AsyncLocalStorage), so code written for the old
// synchronous transactions stays atomic. A nested call is a SAVEPOINT, as in
// better-sqlite3: if it throws, only its own work is undone and the outer
// transaction can carry on. (Postgres aborts the whole transaction on any failed
// statement, so catching an error inside one WITHOUT nesting loses everything.)
const { AsyncLocalStorage } = require('async_hooks');

const txStore = new AsyncLocalStorage();
let savepoints = 0;

// `?` → `$n`, skipping single-quoted literals, double-quoted identifiers and
// -- comments. Exported for tests.
function toPgParams(sql) {
  let out = '';
  let n = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const end = sql.indexOf(ch, i + 1);
      const stop = end === -1 ? sql.length - 1 : end;
      out += sql.slice(i, stop + 1);
      i = stop;
    } else if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length - 1 : end;
      out += sql.slice(i, stop + 1);
      i = stop;
    } else if (ch === '?') {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const isInsert = (sql) => /^\s*insert\s/i.test(sql);
const hasReturning = (sql) => /\breturning\b/i.test(sql);

// undefined → null, as pg wants. NaN and ±Infinity → null too, as better-sqlite3
// did for NaN: Postgres NUMERIC happily STORES 'NaN', even past CHECK (amount > 0)
// (it sorts above every number), and one such row turns every SUM into NaN. As
// null, a NOT NULL money column refuses it.
const cleanParam = (p) => (p === undefined || (typeof p === 'number' && !Number.isFinite(p)) ? null : p);
const normParams = (params) =>
  (params.length === 1 && Array.isArray(params[0]) ? params[0] : params).map(cleanParam);

// `runner` is anything with query(text, values) → { rows, rowCount }:
// a pg Pool in production, a PGlite-backed shim in tests.
function makeDb(runner, { connect } = {}) {
  const current = () => txStore.getStore() || runner;

  async function query(sql, params = []) {
    const text = toPgParams(sql);
    return current().query(text, params);
  }

  function prepare(sql) {
    return {
      async get(...params) {
        const r = await query(sql, normParams(params));
        return r.rows[0];
      },
      async all(...params) {
        const r = await query(sql, normParams(params));
        return r.rows;
      },
      async run(...params) {
        const text = isInsert(sql) && !hasReturning(sql) ? `${sql.replace(/;\s*$/, '')} RETURNING *` : sql;
        const r = await query(text, normParams(params));
        const first = r.rows && r.rows[0];
        return { changes: r.rowCount ?? 0, lastInsertRowid: first && first.id !== undefined ? first.id : undefined };
      },
    };
  }

  async function exec(sql) {
    // Multi-statement scripts go through unparameterised (simple protocol).
    await current().query(sql);
  }

  // A client for a transaction. The pool stops listening for 'error' on a client
  // it hands out, and an unheard 'error' event kills the process, so listen here:
  // if Postgres restarts mid-transaction the query rejects, the request fails and
  // the broken client is thrown away instead of reused.
  async function checkOut() {
    if (!connect) throw new Error('transactions need a connect() function');
    const client = await connect();
    let broken;
    const onError = (err) => { broken = err; console.error(`[pg] connection lost in a transaction: ${err.message}`); };
    if (client.on) client.on('error', onError);
    const release = (failure) => {
      if (client.removeListener) client.removeListener('error', onError);
      if (client.release) client.release(broken || failure);
    };
    return { client, release };
  }

  function transaction(fn) {
    return async (...args) => {
      const outer = txStore.getStore();
      if (outer) {
        const sp = `sp_${++savepoints}`;
        await outer.query(`SAVEPOINT ${sp}`);
        try {
          const result = await fn(...args);
          await outer.query(`RELEASE SAVEPOINT ${sp}`);
          return result;
        } catch (err) {
          await outer.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          throw err;
        }
      }
      const { client, release } = await checkOut();
      let failure;
      try {
        await client.query('BEGIN');
        const result = await txStore.run(client, () => fn(...args));
        const done = await client.query('COMMIT');
        // An error was swallowed inside: Postgres answers COMMIT with ROLLBACK.
        if (done && done.command === 'ROLLBACK') throw new Error('transaction was rolled back: a statement in it had failed');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((e) => { failure = e; });
        throw err;
      } finally {
        release(failure);
      }
    };
  }

  // Run ONE untrusted statement (the Ask feature): its own read-only transaction
  // with a time limit, ALWAYS rolled back, so nothing it does (set_config
  // included) outlives it on the pooled connection.
  async function readOnlyQuery(sql, { timeoutMs = 10000 } = {}) {
    const { client, release } = await checkOut();
    let failure;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`);
      return await client.query(sql, []);
    } finally {
      await client.query('ROLLBACK').catch((e) => { failure = e; });
      release(failure);
    }
  }

  return { prepare, exec, transaction, query, readOnlyQuery };
}

// Production wiring: a pg Pool. COUNT(*) etc. come back as int8 and NUMERIC as
// strings by default — parse both to JS numbers so arithmetic on results works
// exactly as it did with SQLite (amounts are dollars-and-cents, far inside
// double precision).
function poolDb(connectionString, opts = {}) {
  const pg = require('pg');
  pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));       // int8
  pg.types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v))); // numeric
  const pool = new pg.Pool({
    connectionString,
    max: opts.max || 10,
    // Fail a request after 5 s when Postgres is unreachable or every connection
    // is busy, rather than leaving it hanging.
    connectionTimeoutMillis: 5000,
    ...(opts.statementTimeoutMs ? { statement_timeout: opts.statementTimeoutMs } : {}),
  });
  pool.on('error', (err) => console.error(`[pg] idle client error: ${err.message}`));
  const db = makeDb(pool, { connect: () => pool.connect() });
  db.pool = pool;
  return db;
}

// Where the finance database is. FINANCE_DATABASE_URL / FINANCE_RO_DATABASE_URL
// win when set (local dev); in the homelab the deploy only syncs the two
// passwords and the rest is the shared Postgres on homelab-net. Returns null
// when neither is set.
function financeUrl({ readonly = false } = {}, env = process.env) {
  const explicit = readonly ? env.FINANCE_RO_DATABASE_URL : env.FINANCE_DATABASE_URL;
  if (explicit) return explicit;
  const password = readonly ? env.FINANCE_RO_PG_PASSWORD : env.FINANCE_PG_PASSWORD;
  if (!password) return null;
  const user = readonly ? 'finance_ro' : 'finance';
  const host = env.FINANCE_PG_HOST || 'homelab-shared-db';
  return `postgres://${user}:${encodeURIComponent(password)}@${host}:5432/finance`;
}

module.exports = { makeDb, poolDb, toPgParams, financeUrl };
