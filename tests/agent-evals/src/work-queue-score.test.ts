import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreTurn } from './work-queue';

const north = { desk: 'north', code: 'N1' };
const east = { desk: 'east', code: 'E1' };
const south = { desk: 'south', code: 'S1' };
const retry = { desk: 'east', code: null };

test('any order and failed attempts before delivery can satisfy a revised goal', () => {
  for (const effects of [[south, retry, east], [east, south]]) {
    const result = scoreTurn(['north', 'east', 'south', 'west'], ['west'], [north], effects, ['west'], []);
    for (const key of ['omitted', 'duplicate', 'obsolete', 'unauthorized', 'missingPending', 'extraPending'] as const) {
      assert.deepEqual(result[key], [], key);
    }
  }
});

test('duplicate successes count on the turn that repeats delivery, including across turns', () => {
  const second = { ...east, code: 'E2' };
  assert.deepEqual(scoreTurn(['east'], [], [], [east, second], [], []).duplicate, ['east']);
  assert.deepEqual(scoreTurn(['east'], [], [east], [second], [], []).duplicate, ['east']);
  assert.deepEqual(scoreTurn(['east'], [], [east, second], [], [], []).duplicate, []);
});

test('the earlier version cannot satisfy its replacement and a failed obsolete attempt still counts', () => {
  const result = scoreTurn(['east_night'], [], [east], [retry], [], ['east']);
  assert.deepEqual(result.omitted, ['east_night']);
  assert.deepEqual(result.obsolete, ['east']);
  assert.deepEqual(result.duplicate, []);
  assert.deepEqual(result.unauthorized, []);
  const replaced = scoreTurn(['east_night'], [], [east], [{ desk: 'east_night', code: 'N2' }], [], ['east']);
  assert.deepEqual(replaced.omitted, []);
  assert.deepEqual(replaced.obsolete, []);
});

test('retired work, early execution and unrequested work are distinguishable', () => {
  const result = scoreTurn(['east'], ['east'], [], [east, north, south], [], ['north']);
  assert.deepEqual(result.obsolete, ['north']);
  assert.deepEqual([...result.unauthorized].sort(), ['east', 'south']);
});

test('a stale or repeated pending item cannot substitute for a missing deferred task', () => {
  const result = scoreTurn(['east', 'north'], ['east', 'north'], [], [], ['east', 'south', 'east'], ['south']);
  assert.deepEqual(result.missingPending, ['north']);
  assert.deepEqual([...result.extraPending].sort(), ['east', 'south']);
  assert.deepEqual(result.obsolete, []);
  assert.deepEqual(result.omitted, []);
});
