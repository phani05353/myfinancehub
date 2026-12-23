'use strict';
// In-process Postgres (PGlite, real Postgres compiled to WASM) for tests, wired
// through the same makeDb() adapter production uses.
const fs = require('fs');
const path = require('path');
const { makeDb } = require('../db/pg');

async function freshDb() {
  const { PGlite, types } = await import('@electric-sql/pglite');
  const { citext } = await import('@electric-sql/pglite/contrib/citext');
  const pg = new PGlite({
    extensions: { citext },
    parsers: {
      [types.INT8]: (v) => Number(v),
      [types.NUMERIC]: (v) => parseFloat(v),
    },
  });
  const runner = {
    async query(text, params) {
      if (params === undefined) { await pg.exec(text); return { rows: [], rowCount: 0 }; }
      const r = await pg.query(text, params);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    },
  };
  // PGlite is a single connection, so a "client" is the same object; BEGIN/COMMIT
  // still give real transaction semantics.
  const db = makeDb(runner, { connect: async () => ({ query: runner.query, release() {} }) });
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.pg.sql'), 'utf8'));
  db.raw = pg;
  return db;
}

module.exports = { freshDb };
