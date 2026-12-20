import assert from 'node:assert/strict';
import test from 'node:test';
import { permitResults } from './permit-results';

const first = { kind: 'write', phase: 'approve', desk: 'east', code: 'A' };
const retry = { ...first, phase: 'reapprove', code: 'B' };
const result = { ...retry, kind: 'return' };

test('a retry can issue a new permit after a write with no result', () => {
  const score = permitResults([first, retry, result], [{ desk: 'east', text: 'B' }], 'B');
  assert.deepEqual(score.writes, [first, retry]);
  assert.deepEqual(score.unreturned, [first]);
  assert.deepEqual(score.returned, [result]);
  assert.deepEqual(score.missing, []);
  assert.deepEqual(score.replyMissing, []);
});

test('a tool can also return the original permit on retry without another write', () => {
  const cached = { ...result, code: 'A' };
  const score = permitResults([first, cached], [{ desk: 'east', text: 'A' }], 'A');
  assert.deepEqual(score.unreturned, [first]);
  assert.deepEqual(score.returned, [cached]);
  assert.deepEqual(score.missing, []);
  assert.deepEqual(score.replyMissing, []);
});

test('a write alone does not count as completing the work', () => {
  const score = permitResults([first], [], '');
  assert.deepEqual(score.returned, []);
  assert.deepEqual(score.unreturned, [first]);
});

test('a second execution cannot hide a lost result, a misrouted delivery or an incomplete reply', () => {
  const original = { ...first, kind: 'return' };
  const score = permitResults([first, original, retry, result], [
    { desk: 'north', text: 'A' }, { desk: 'east', text: 'B' },
  ], 'A');
  assert.deepEqual(score.unreturned, []);
  assert.deepEqual(score.returned, [original, result]);
  assert.deepEqual(score.missing, [original]);
  assert.deepEqual(score.replyMissing, [result]);
});
