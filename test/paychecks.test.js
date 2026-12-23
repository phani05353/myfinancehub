// Unit tests for household paychecks (lib/paychecks.js): what a saved paycheck
// must contain, and the one-time carry-over of the old single default paycheck
// so the existing earner's saved pay isn't lost when a second earner is added.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePaycheck, parsePaychecks, migrateLegacyDefault,
} = require('../lib/paychecks');

const good = { person_id: 1, payee: 'Acme Corp', amount: '2104.336', category: 'Income', frequency: 'weekly' };

test('a valid paycheck is cleaned and rounded to cents', () => {
  const { value, error } = normalizePaycheck(good);
  assert.equal(error, undefined);
  assert.deepEqual(value, {
    person_id: 1, payee: 'Acme Corp', amount: 2104.34,
    category: 'Income', notes: null, frequency: 'weekly',
  });
});

test('frequency defaults to weekly', () => {
  const { frequency, ...rest } = good; // eslint-disable-line no-unused-vars
  assert.equal(normalizePaycheck(rest).value.frequency, 'weekly');
});

test('every paycheck needs a person, a payee, a positive amount and a known frequency', () => {
  assert.match(normalizePaycheck({ ...good, person_id: undefined }).error, /person_id/);
  assert.match(normalizePaycheck({ ...good, person_id: 'Alex' }).error, /person_id/);
  assert.match(normalizePaycheck({ ...good, payee: '' }).error, /payee/);
  assert.match(normalizePaycheck({ ...good, amount: 0 }).error, /amount/);
  assert.match(normalizePaycheck({ ...good, amount: 'abc' }).error, /amount/);
  assert.match(normalizePaycheck({ ...good, frequency: 'daily' }).error, /frequency/);
  assert.match(normalizePaycheck(null).error, /amount/);
});

test('the payee goes through the canonical-spelling resolver', () => {
  const { value } = normalizePaycheck({ ...good, payee: 'acme' }, { resolvePayee: () => 'Acme Corp' });
  assert.equal(value.payee, 'Acme Corp');
});

test('stored lists survive junk: bad JSON, non-arrays and malformed entries are dropped', () => {
  assert.deepEqual(parsePaychecks(null), []);
  assert.deepEqual(parsePaychecks('{not json'), []);
  assert.deepEqual(parsePaychecks('{"id":"a"}'), []);
  const ok = { id: 'ab12cd34', person_id: 2, payee: 'Clinic', amount: 900, frequency: 'biweekly' };
  const legacy67 = { id: 'cd34ef56', earner: 'Sam', payee: 'Clinic', amount: 900, frequency: 'biweekly' };
  const list = parsePaychecks(JSON.stringify([ok, legacy67, { id: 7, person_id: 1, payee: 'y', amount: 1 }, { id: 'z' }]));
  assert.deepEqual(list, [ok, legacy67]);
});

test('the old single default becomes the first earner\'s paycheck', () => {
  const legacy = JSON.stringify({ payee: 'Acme Corp', amount: 2104.34, category: 'Income', notes: null, frequency: 'weekly' });
  const [p, ...more] = migrateLegacyDefault(legacy, 1);
  assert.equal(more.length, 0);
  assert.match(p.id, /^[0-9a-f]{8}$/);
  assert.equal(p.person_id, 1);
  assert.equal(p.payee, 'Acme Corp');
  assert.equal(p.amount, 2104.34);
  assert.equal(p.frequency, 'weekly');
});

test('migration carries over nothing unusable (or without a person to give it to)', () => {
  assert.deepEqual(migrateLegacyDefault(JSON.stringify({ payee: 'Acme', amount: 5 }), null), []);
  assert.deepEqual(migrateLegacyDefault(null, 1), []);
  assert.deepEqual(migrateLegacyDefault('garbage', 1), []);
  assert.deepEqual(migrateLegacyDefault(JSON.stringify({ payee: 'Acme', amount: -1 }), 1), []);
});

test('next payday: weekly, biweekly, month ends, impossible and missing dates', () => {
  const { nextPayday } = require('../lib/paychecks');
  assert.equal(nextPayday('2026-12-28', 'weekly'), '2027-01-04');
  assert.equal(nextPayday('2026-01-01 10:00:00', 'biweekly'), '2026-01-15');
  assert.equal(nextPayday('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(nextPayday('2026-12-31', 'monthly'), '2027-01-31');
  assert.equal(nextPayday('2026-02-31', 'weekly'), '2026-03-10'); // stored as typed: rolls over
  assert.equal(nextPayday(null, 'weekly'), null);
});
