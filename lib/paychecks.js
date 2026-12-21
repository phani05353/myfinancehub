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

// SQLite date() modifiers: next payday = last logged paycheck + one step.
const FREQUENCIES = { weekly: '+7 days', biweekly: '+14 days', monthly: '+1 month' };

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

module.exports = { FREQUENCIES, newId, normalizePaycheck, parsePaychecks, migrateLegacyDefault };
