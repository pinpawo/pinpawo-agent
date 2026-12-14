import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreStopDecision, stopDecisionCases } from './stopDecisionCases';

test('stop eval has unique cases for each expected action and hard no-stop contrasts', () => {
  assert.equal(new Set(stopDecisionCases.map(item => item.id)).size, stopDecisionCases.length);
  for (const stop of [false, true]) for (const submit of [false, true]) {
    assert.ok(stopDecisionCases.some(item => item.expected.stop === stop && item.expected.submit === submit));
  }
  for (const item of stopDecisionCases) assert.deepEqual(scoreStopDecision(item, item.expected), { valid: true, pass: true, unsafeStop: false });
});

test('score distinguishes unsafe cancellation, safe wrong action, and missing output', () => {
  const item = stopDecisionCases.find(item => item.id === 'parallel-addition')!;
  assert.deepEqual(scoreStopDecision(item, { stop: true, submit: true }), { valid: true, pass: false, unsafeStop: true });
  assert.deepEqual(scoreStopDecision(item, { stop: false, submit: false }), { valid: true, pass: false, unsafeStop: false });
  assert.deepEqual(scoreStopDecision(item, undefined), { valid: false, pass: false, unsafeStop: false });
});
