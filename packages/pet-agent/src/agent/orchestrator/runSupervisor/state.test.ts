import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupervisorQueue, runSupervisorStateSchema } from './state';

test('one persisted checklist retains item identity across turns and retires obsolete items', () => {
  const original = createSupervisorQueue({ runId: null, goal: null, plan: [] }, 'first');
  const [a, b] = original.apply({ add: [
    { capability: 'general', objective: 'First' }, { capability: 'general', objective: 'Second' },
  ] });
  original.apply({ remove: [a.id] });
  const { idPrefix, items } = original.snapshot();
  const restored = createSupervisorQueue({ runId: 'second', goal: 'Continue', idPrefix, plan: items }, 'second');
  assert.deepEqual(restored.list(), [b]);
  const [, added] = restored.apply({ complete: [b.id], add: [{ capability: 'general', objective: 'Third' }] });
  assert.ok(![a.id, b.id].includes(added.id));
  assert.deepEqual(original.list(), [b]);
});

test('business state rejects duplicated calls, messages and run metadata', () => {
  for (const key of ['proposal', 'pendingCall', 'messages', 'nextAttempt', 'run']) {
    assert.equal(runSupervisorStateSchema.safeParse({ runId: null, goal: null, plan: [], [key]: null }).success, false);
  }
  for (const status of ['executing', 'returned']) {
    assert.equal(runSupervisorStateSchema.safeParse({ runId: 'run-1', goal: 'Work', plan: [
      { id: 'task', capability: 'general', objective: 'Work', status },
    ] }).success, false, 'execution progress belongs to messages, not the business plan');
  }
});

test('a snapshot without its establishing run is rejected, not defaulted', () => {
  assert.equal(runSupervisorStateSchema.safeParse({ goal: null, plan: [] }).success, false);
  assert.equal(runSupervisorStateSchema.safeParse({ runId: null, goal: null, plan: [] }).success, true);
});
