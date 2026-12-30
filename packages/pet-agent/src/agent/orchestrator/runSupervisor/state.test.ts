import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkQueue, workQueueSnapshotSchema } from '../../workQueue/queue';
import { initialWorkQueue, prepareWorkQueue, supervisorAgentStateSchema } from './state';

test('one persisted checklist retains item identity across turns and retires obsolete items', () => {
  const original = createWorkQueue(initialWorkQueue('first'));
  const [a, b] = original.apply({ add: [
    { capability: 'general', objective: 'First' }, { capability: 'general', objective: 'Second' },
  ] });
  original.apply({ remove: [a.id] });
  const restored = createWorkQueue(original.snapshot());
  assert.deepEqual(restored.list(), [b]);
  const [, added] = restored.apply({ complete: [b.id], add: [{ capability: 'general', objective: 'Third' }] });
  assert.ok(![a.id, b.id].includes(added.id));
  assert.deepEqual(original.list(), [b]);
});

test('fresh requests keep only pending work and never reuse a finished side request ID', () => {
  const request = { capability: 'general', objective: 'Inspect' };
  const queue = createWorkQueue(initialWorkQueue('initial'));
  const [pending] = queue.apply({ add: [request] });
  let saved = { workQueueRunId: 'initial', workQueue: queue.snapshot() };
  const issued = new Set([pending.id]);
  for (const runId of ['one', 'two', 'three']) {
    const fresh = prepareWorkQueue(saved);
    assert.equal(fresh.workQueueRunId, saved.workQueueRunId);
    assert.ok(fresh.workQueue);
    assert.deepEqual(fresh.workQueue.items, [pending]);
    const current = createWorkQueue(fresh.workQueue);
    const [, side] = current.apply({ add: [request] });
    assert.ok(!issued.has(side.id));
    issued.add(side.id);
    current.apply({ complete: [side.id] });
    saved = { workQueueRunId: runId, workQueue: current.snapshot() };
    assert.deepEqual(saved.workQueue.items, [pending, { ...side, status: 'completed' }]);
  }
  const { workQueue } = prepareWorkQueue(saved);
  assert.ok(workQueue);
  const last = createWorkQueue(workQueue);
  last.apply({ remove: [pending.id] });
  const fresh = prepareWorkQueue({ workQueueRunId: 'last', workQueue: last.snapshot() });
  assert.deepEqual(fresh, { workQueue: null, workQueueRunId: null });
  const [independent] = createWorkQueue(initialWorkQueue('independent')).apply({ add: [request] });
  assert.ok(!issued.has(independent.id));
});

test('the shared queue snapshot excludes execution, ownership and message metadata', () => {
  const queue = initialWorkQueue('initial');
  for (const key of ['goal', 'proposal', 'pendingCall', 'messages', 'nextAttempt', 'run', 'runId', 'workQueueRunId']) {
    assert.equal(workQueueSnapshotSchema.safeParse({ ...queue, [key]: null }).success, false);
  }
  for (const status of ['executing', 'returned']) {
    assert.equal(workQueueSnapshotSchema.safeParse({ ...queue, items: [
      { id: 'task', capability: 'general', objective: 'Work', status },
    ] }).success, false, 'execution progress belongs to messages');
  }
});

test('Supervisor requires an initialized queue, while a fresh Root can have no queue or owner', () => {
  const empty = { workQueue: null, workQueueRunId: null };
  assert.deepEqual(prepareWorkQueue(empty), empty);
  assert.equal(supervisorAgentStateSchema.safeParse(empty).success, false);
  assert.equal(supervisorAgentStateSchema.safeParse({ workQueue: { items: [] } }).success, false);
  const workQueue = initialWorkQueue('current');
  assert.deepEqual(supervisorAgentStateSchema.parse({ workQueue }).workQueue, workQueue);
});
