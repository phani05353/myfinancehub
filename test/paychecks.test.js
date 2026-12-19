// Unit tests for household paychecks (lib/paychecks.js): what a saved paycheck
// must contain, and the one-time carry-over of the old single default paycheck
// so the existing earner's saved pay isn't lost when a second earner is added.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePaycheck, parsePaychecks, migrateLegacyDefault,
} = require('../lib/paychecks');

const good = { earner: 'Alex', payee: 'Acme Corp', amount: '2104.336', category: 'Income', frequency: 'weekly' };

test('a valid paycheck is cleaned and rounded to cents', () => {
  const { value, error } = normalizePaycheck(good);
  assert.equal(error, undefined);
  assert.deepEqual(value, {
    earner: 'Alex', payee: 'Acme Corp', amount: 2104.34,
    category: 'Income', notes: null, frequency: 'weekly',
  });
});

test('frequency defaults to weekly', () => {
  const { frequency, ...rest } = good;
  assert.equal(normalizePaycheck(rest).value.frequency, 'weekly');
});

test('every paycheck needs an earner, a payee, a positive amount and a known frequency', () => {
  assert.match(normalizePaycheck({ ...good, earner: '  ' }).error, /earner/);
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
  const ok = { id: 'ab12cd34', earner: 'Sam', payee: 'Clinic', amount: 900, frequency: 'biweekly' };
  const list = parsePaychecks(JSON.stringify([ok, { id: 7, earner: 'x', payee: 'y', amount: 1 }, { id: 'z' }]));
  assert.deepEqual(list, [ok]);
});

test('the old single default becomes the first earner\'s paycheck', () => {
  const legacy = JSON.stringify({ payee: 'Acme Corp', amount: 2104.34, category: 'Income', notes: null, frequency: 'weekly' });
  const [p, ...more] = migrateLegacyDefault(legacy, 'Alex');
  assert.equal(more.length, 0);
  assert.match(p.id, /^[0-9a-f]{8}$/);
  assert.equal(p.earner, 'Alex');
  assert.equal(p.payee, 'Acme Corp');
  assert.equal(p.amount, 2104.34);
  assert.equal(p.frequency, 'weekly');
});

test('migration falls back to "Me" without a name, and carries over nothing unusable', () => {
  assert.equal(migrateLegacyDefault(JSON.stringify({ payee: 'Acme', amount: 5 }), '')[0].earner, 'Me');
  assert.deepEqual(migrateLegacyDefault(null, 'Alex'), []);
  assert.deepEqual(migrateLegacyDefault('garbage', 'Alex'), []);
  assert.deepEqual(migrateLegacyDefault(JSON.stringify({ payee: 'Acme', amount: -1 }), 'Alex'), []);
});
