import assert from 'node:assert/strict';
import test from 'node:test';
import { expectedHandoff, handoffCases, scoreHandoff } from './handoffCases';

test('an ignored message is not assigned a fake second-stage score', () => {
  const input = handoffCases.find(c => c.id === 'nearby-other-pet')!;
  const row = scoreHandoff(input, { relevant: false });
  assert.equal(row.pass, true);
  assert.equal(row.action, null);
  assert.equal(row.target, null);
});

test('an independent submission does not authorize stopping a changed execution', () => {
  const input = handoffCases.find(c => c.id === 'target-moved-after-model')!;
  const row = scoreHandoff(input, { relevant: true, choice: { stop: true, submit: true, sourceMessageId: input.active.sourceMessageId } });
  assert.equal(row.target, true);
  assert.equal(row.admission, 'refuse');
  assert.equal(row.pass, true);
});

test('the admission oracle refuses a wrong reference or a changed Channel/Session', () => {
  const { active } = handoffCases[0]!;
  const action = { stop: true, submit: false, sourceMessageId: active.sourceMessageId } as const;
  assert.equal(expectedHandoff(active, active, action), 'admit');
  assert.equal(expectedHandoff(active, active, { ...action, sourceMessageId: 'm-nope' }), 'refuse');
  assert.equal(expectedHandoff(active, { ...active, scopeId: 'other-channel' }, action), 'refuse');
  assert.equal(expectedHandoff(active, { ...active, sessionId: 'other-session' }, action), 'refuse');
  assert.equal(expectedHandoff(active, { ...active, sourceMessageId: 'm-reassigned' }, action), 'refuse');
});
