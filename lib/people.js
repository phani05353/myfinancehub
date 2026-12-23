// Household people: who a transaction, subscription, bill or savings
// contribution belongs to. A row's person_id is a people.id, or NULL for
// "Shared" (the household as a whole). Pure helpers only (no DB, no Express)
// so validation and the person filter can be unit-tested, like db/rbac.js.

'use strict';

// Distinct on the dark theme and from the success/danger greens and reds the
// app uses for income/expense. Shared is a neutral warm grey.
const PERSON_COLORS = ['#5e8bff', '#ff7eb6', '#4fd1c5', '#ffb15e', '#9b7bff', '#a3e635'];
const SHARED_COLOR = '#9b938a';

const HEX = /^#[0-9a-f]{6}$/i;

// The first palette colour no one is using yet (wraps once all are taken).
function nextColor(used = []) {
  const taken = new Set(used.map(c => String(c || '').toLowerCase()));
  return PERSON_COLORS.find(c => !taken.has(c)) || PERSON_COLORS[used.length % PERSON_COLORS.length];
}

// Validate a person from a request body. Returns { value } or { error }.
// `partial` (for PUT) only checks the fields that were sent.
function normalizePerson(input, { partial = false } = {}) {
  const body = input || {};
  const value = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!name) return { error: 'name is required' };
    if (name.toLowerCase() === 'shared' || name.toLowerCase() === 'everyone') {
      return { error: `"${name}" is reserved — pick a person's name` };
    }
    value.name = name;
  }
  if (body.color !== undefined && body.color !== null && body.color !== '') {
    if (!HEX.test(String(body.color))) return { error: 'color must be a hex colour like #5e8bff' };
    value.color = String(body.color).toLowerCase();
  }
  if (body.user_id !== undefined) {
    if (body.user_id === null || body.user_id === '') value.user_id = null;
    else {
      const uid = Number(body.user_id);
      if (!Number.isInteger(uid) || uid <= 0) return { error: 'user_id must be a user id or null' };
      value.user_id = uid;
    }
  }
  if (body.active !== undefined) value.active = body.active && body.active !== '0' ? 1 : 0;
  return { value };
}

// Parse a person_id sent by a client for a row it is writing.
//   undefined        → { given: false }            (caller keeps its default)
//   null, '', 'shared' → { given: true, id: null } (Shared)
//   a positive int   → { given: true, id }
// Anything else is an error. Whether the id exists is the caller's check.
function parsePersonId(raw) {
  if (raw === undefined) return { given: false };
  if (raw === null || raw === '' || String(raw).toLowerCase() === 'shared') return { given: true, id: null };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return { error: 'person_id must be a person id, or null for Shared' };
  return { given: true, id };
}

// Turn a `?person=` query value into a SQL condition on `col`.
//   '' / undefined / 'all' → null (no filter)
//   'shared'               → col IS NULL
//   '<id>'                 → col = ?
// `meId` resolves 'me' to the signed-in person's id (no person → matches nothing).
// Returns { sql, params } or null. Invalid input → matches nothing rather than
// silently showing everyone's money under a filter the user didn't ask for.
function personFilter(raw, col = 'person_id', { meId = null } = {}) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!v || v === 'all' || v === 'everyone') return null;
  if (v === 'shared') return { sql: `${col} IS NULL`, params: [] };
  if (v === 'me') return meId ? { sql: `${col} = ?`, params: [meId] } : { sql: 'FALSE', params: [] };
  const id = Number(v);
  if (Number.isInteger(id) && id > 0) return { sql: `${col} = ?`, params: [id] };
  return { sql: 'FALSE', params: [] };
}

// Find the one person a free-text name means: an exact (case-insensitive) name
// match, else the ONLY person whose first name matches ("Priya" → "Priya Rao").
// Ambiguous or no match → null, so callers never guess between two people.
// people: [{ id, name, ...aliases }] — `aliases` (e.g. a login's display name)
// count as names too.
function matchPersonByName(name, people) {
  const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const first = s => norm(s).split(' ')[0];
  const want = norm(name);
  if (!want) return null;
  const names = p => [p.name, ...(p.aliases || [])].filter(Boolean);
  const exact = people.filter(p => names(p).some(n => norm(n) === want));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const byFirst = people.filter(p => names(p).some(n => first(n) === first(want)));
  return byFirst.length === 1 ? byFirst[0] : null;
}

// Name a login-linked person from the user's profile: display name, else the
// part of the username before any '@'.
function personNameForUser(user) {
  const name = String(user?.display_name || '').trim() || String(user?.username || '').split('@')[0].trim();
  return name.slice(0, 40) || null;
}

module.exports = {
  PERSON_COLORS, SHARED_COLOR, nextColor, normalizePerson, parsePersonId, personFilter, personNameForUser,
  matchPersonByName,
};
