// Unit tests for household people (lib/people.js): validating a person, reading
// the person a client assigned to a row, and the ?person= filter every report
// uses. The filter must never widen to "everyone" on input it doesn't understand.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PERSON_COLORS, nextColor, normalizePerson, parsePersonId, personFilter, personNameForUser, matchPersonByName,
} = require('../lib/people');

test('a person needs a name; Shared and Everyone are reserved', () => {
  assert.deepEqual(normalizePerson({ name: '  Sam   Lee ' }).value, { name: 'Sam Lee' });
  assert.match(normalizePerson({ name: ' ' }).error, /name/);
  assert.match(normalizePerson({ name: 'shared' }).error, /reserved/);
  assert.match(normalizePerson({ name: 'Everyone' }).error, /reserved/);
});

test('colour, linked login and active flag are validated', () => {
  assert.equal(normalizePerson({ name: 'A', color: '#FF7EB6' }).value.color, '#ff7eb6');
  assert.match(normalizePerson({ name: 'A', color: 'pink' }).error, /color/);
  assert.equal(normalizePerson({ name: 'A', user_id: '3' }).value.user_id, 3);
  assert.equal(normalizePerson({ name: 'A', user_id: null }).value.user_id, null);
  assert.match(normalizePerson({ name: 'A', user_id: 'x' }).error, /user_id/);
  assert.equal(normalizePerson({ name: 'A', active: 0 }).value.active, 0);
});

test('a partial update only checks what was sent', () => {
  assert.deepEqual(normalizePerson({ color: '#4fd1c5' }, { partial: true }).value, { color: '#4fd1c5' });
  assert.match(normalizePerson({ name: '' }, { partial: true }).error, /name/);
});

test('colours: the first unused one, wrapping once all are taken', () => {
  assert.equal(nextColor([]), PERSON_COLORS[0]);
  assert.equal(nextColor([PERSON_COLORS[0].toUpperCase()]), PERSON_COLORS[1]);
  assert.ok(PERSON_COLORS.includes(nextColor(PERSON_COLORS)));
});

test('a row\'s person: absent keeps the default, empty/shared is Shared, ids must be ints', () => {
  assert.deepEqual(parsePersonId(undefined), { given: false });
  assert.deepEqual(parsePersonId(null), { given: true, id: null });
  assert.deepEqual(parsePersonId(''), { given: true, id: null });
  assert.deepEqual(parsePersonId('Shared'), { given: true, id: null });
  assert.deepEqual(parsePersonId('4'), { given: true, id: 4 });
  assert.match(parsePersonId('4.5').error, /person_id/);
  assert.match(parsePersonId(-1).error, /person_id/);
});

test('?person= filter: everyone, shared, an id, me', () => {
  assert.equal(personFilter(undefined), null);
  assert.equal(personFilter('all'), null);
  assert.equal(personFilter('everyone'), null);
  assert.deepEqual(personFilter('shared', 't.person_id'), { sql: 't.person_id IS NULL', params: [] });
  assert.deepEqual(personFilter('2'), { sql: 'person_id = ?', params: [2] });
  assert.deepEqual(personFilter('me', 'person_id', { meId: 5 }), { sql: 'person_id = ?', params: [5] });
});

test('?person= filter never widens to everyone on bad input', () => {
  assert.deepEqual(personFilter('me'), { sql: 'FALSE', params: [] });
  assert.deepEqual(personFilter('bob'), { sql: 'FALSE', params: [] });
  assert.deepEqual(personFilter('1 OR 1=1'), { sql: 'FALSE', params: [] });
});

test('a login-linked person is named from the display name, else the username', () => {
  assert.equal(personNameForUser({ display_name: 'Sam', username: 'x@y.z' }), 'Sam');
  assert.equal(personNameForUser({ display_name: '', username: 'alex@example.com' }), 'alex');
  assert.equal(personNameForUser({}), null);
});

test('a free-text name finds exactly one person: exact, else a unique first name', () => {
  const people = [
    { id: 1, name: 'Alex Kim' },
    { id: 2, name: 'Sam Rivera', aliases: ['Samantha Rivera', 'sam'] },
    { id: 3, name: 'Jo Lee' }, { id: 4, name: 'Jo Park' },
  ];
  assert.equal(matchPersonByName('alex kim', people).id, 1);
  assert.equal(matchPersonByName('Alex', people).id, 1);          // first name, unique
  assert.equal(matchPersonByName('Samantha', people).id, 2);      // via a login alias
  assert.equal(matchPersonByName('SAM', people).id, 2);
  assert.equal(matchPersonByName('Jo', people), null);            // two Jos → don't guess
  assert.equal(matchPersonByName('Wife', people), null);
  assert.equal(matchPersonByName('', people), null);
});
