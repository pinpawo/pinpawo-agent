import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSupervisorQueue, emptySupervisorState, prepareSupervisorState, runSupervisorStateSchema, supervisorSnapshot,
} from './state';

test('one persisted checklist retains item identity across turns and retires obsolete items', () => {
  const original = createSupervisorQueue({ runId: null, plan: [] }, 'first');
  const [a, b] = original.apply({ add: [
    { capability: 'general', objective: 'First' }, { capability: 'general', objective: 'Second' },
  ] });
  original.apply({ remove: [a.id] });
  const { idPrefix, items } = original.snapshot();
  const restored = createSupervisorQueue({ runId: 'second', idPrefix, plan: items }, 'second');
  assert.deepEqual(restored.list(), [b]);
  const [, added] = restored.apply({ complete: [b.id], add: [{ capability: 'general', objective: 'Third' }] });
  assert.ok(![a.id, b.id].includes(added.id));
  assert.deepEqual(original.list(), [b]);
});

test('fresh requests keep only pending work and never reuse a finished side request ID', () => {
  const request = { capability: 'general', objective: 'Inspect' };
  const queue = createSupervisorQueue(emptySupervisorState(), 'initial');
  const [pending] = queue.apply({ add: [request] });
  let saved = supervisorSnapshot('initial', queue.snapshot());
  const issued = new Set([pending.id]);
  for (const runId of ['one', 'two', 'three']) {
    const fresh = prepareSupervisorState(runSupervisorStateSchema.parse(saved));
    assert.equal(fresh.runId, saved.runId);
    assert.deepEqual(fresh.plan, [pending]);
    const current = createSupervisorQueue(fresh, runId);
    const [, side] = current.apply({ add: [request] });
    assert.ok(!issued.has(side.id));
    issued.add(side.id);
    current.apply({ complete: [side.id] });
    saved = supervisorSnapshot(runId, current.snapshot());
    assert.deepEqual(saved.plan, [pending, { ...side, status: 'completed' }]);
  }
  const last = createSupervisorQueue(prepareSupervisorState(saved), 'last');
  last.apply({ remove: [pending.id] });
  const fresh = prepareSupervisorState(supervisorSnapshot('last', last.snapshot()));
  assert.deepEqual(fresh, emptySupervisorState());
  const [independent] = createSupervisorQueue(fresh, 'independent').apply({ add: [request] });
  assert.ok(!issued.has(independent.id));
});

test('business state rejects duplicated calls, messages and run metadata', () => {
  for (const key of ['goal', 'proposal', 'pendingCall', 'messages', 'nextAttempt', 'run']) {
    assert.equal(runSupervisorStateSchema.safeParse({ runId: null, plan: [], [key]: null }).success, false);
  }
  for (const status of ['executing', 'returned']) {
    assert.equal(runSupervisorStateSchema.safeParse({ runId: 'run-1', plan: [
      { id: 'task', capability: 'general', objective: 'Work', status },
    ] }).success, false, 'execution progress belongs to messages, not the business plan');
  }
});

test('a snapshot without its establishing run is rejected, not defaulted', () => {
  assert.equal(runSupervisorStateSchema.safeParse({ plan: [] }).success, false);
  assert.equal(runSupervisorStateSchema.safeParse({ runId: null, plan: [] }).success, true);
});
