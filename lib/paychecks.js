// Household paychecks: one saved paycheck per earner (or per job), so logging
// anyone's regular pay is one tap. Pure functions only (no DB, no Express) so
// the validation and the one-time migration can be unit-tested on their own,
// like db/rbac.js and db/sql-safety.js. server.js owns storage: a JSON array in
// app_settings under the key 'paychecks'.
//
// This replaced the single household-wide 'default_income' setting (PR #66),
// which could only hold one earner's pay. Paychecks saved by PR #67 named their
// earner as free text (`earner`); they now point at a household person
// (`person_id`, see lib/people.js) and server.js converts the old ones once.

'use strict';

const crypto = require('crypto');

// Next payday = last logged paycheck + one step (see nextPayday).
const FREQUENCIES = { weekly: '+7 days', biweekly: '+14 days', monthly: '+1 month' };

// '2026-01-31' + monthly → '2026-02-28'. Done here rather than in SQL because an
// impossible stored date ('2026-02-31', which the forms accept) is an error to
// Postgres; Date.UTC just rolls it over. Returns null if there is no date in it.
function nextPayday(lastDate, frequency) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(lastDate || '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const next = frequency === 'monthly'
    ? new Date(Date.UTC(y, mo + 1, Math.min(d, new Date(Date.UTC(y, mo + 2, 0)).getUTCDate())))
    : new Date(Date.UTC(y, mo, d + (frequency === 'biweekly' ? 14 : 7)));
  return next.toISOString().slice(0, 10);
}

const newId = () => crypto.randomBytes(4).toString('hex');

// Validate and clean one paycheck from a request body. `resolvePayee` maps a
// typed payee onto its canonical spelling (lib/payee.js), so the payday lookup
// matches what the transaction itself was saved under.
// Returns { value } or { error }.
function normalizePaycheck(input, { resolvePayee = s => s } = {}) {
  const { person_id, payee, amount, category, notes, frequency = 'weekly' } = input || {};
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return { error: 'amount must be a positive number' };
  const pid = Number(person_id);
  if (!Number.isInteger(pid) || pid <= 0) return { error: 'person_id is required (whose paycheck is this?)' };
  const pay = String(payee ?? '').trim();
  if (!pay) return { error: 'payee is required' };
  if (!FREQUENCIES[frequency]) {
    return { error: `frequency must be one of: ${Object.keys(FREQUENCIES).join(', ')}` };
  }
  return {
    value: {
      person_id: pid,
      payee: resolvePayee(pay),
      amount: Math.round(amt * 100) / 100,
      category: String(category ?? '').trim().slice(0, 100) || null,
      notes: String(notes ?? '').trim().slice(0, 500) || null,
      frequency,
    },
  };
}

// Parse the stored list, dropping anything malformed rather than failing the
// whole income form over one bad entry.
function parsePaychecks(raw) {
  if (!raw) return [];
  let list;
  try { list = JSON.parse(raw); } catch (_) { return []; }
  if (!Array.isArray(list)) return [];
  // `earner` (free text) is the PR #67 shape, kept until server.js converts it.
  return list.filter(p => p && typeof p.id === 'string' && (p.person_id || p.earner) && p.payee &&
                          Number(p.amount) > 0);
}

// Turn the old single 'default_income' JSON into a one-entry paycheck list for
// `personId` (the first admin, who was the only earner until now).
// Returns [] when there is nothing usable to carry over.
function migrateLegacyDefault(raw, personId) {
  if (!raw) return [];
  let old;
  try { old = JSON.parse(raw); } catch (_) { return []; }
  const { value } = normalizePaycheck({ ...old, person_id: personId });
  return value ? [{ id: newId(), ...value }] : [];
}

module.exports = { FREQUENCIES, nextPayday, newId, normalizePaycheck, parsePaychecks, migrateLegacyDefault };
