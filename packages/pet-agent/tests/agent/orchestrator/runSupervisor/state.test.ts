import assert from 'node:assert/strict';
import test from 'node:test';
import { currentSupervisorTask, runSupervisorStateSchema, updateSupervisorTask } from '../../../../src/agent/orchestrator/runSupervisor/state';

test('current work is derived from plan progress without a second active task record', () => {
  const state = runSupervisorStateSchema.parse({ runId: 'run-1', goal: 'Deliver', plan: [
    { id: 'a', capability: 'general', objective: 'First', status: 'completed' },
    { id: 'b', capability: 'general', objective: 'Second', status: 'pending' },
  ] });
  assert.equal(currentSupervisorTask(state)?.id, 'b');
  const completed = updateSupervisorTask(state, 'b', 'completed');
  assert.equal(currentSupervisorTask(completed), null);
  assert.equal(state.plan[1].status, 'pending');
  assert.throws(() => updateSupervisorTask(state, 'missing', 'completed'));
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
