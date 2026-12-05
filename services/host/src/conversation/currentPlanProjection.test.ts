import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { createCapabilityExecutionMessage } from '@pinpawo/pet-agent/testing';
import { currentPlansEqual, projectCurrentPlan } from './currentPlanProjection';

function execution(workItemId: string, capability: string, lane?: string, source: 'plan' | 'independent' = 'plan') {
  const metadata = { runId: 'run', taskId: 'trace', lane };
  const args = { briefing: 'Plan' };
  return [new AIMessage({ content: '', additional_kwargs: { pinpawo: { ...metadata, source: 'supervisor' } },
    tool_calls: [{ id: `call:${workItemId}`, name: 'delegate_capability', args }] }),
  createCapabilityExecutionMessage({ callId: `call:${workItemId}`, metadata, goal: 'Deliver work',
    execution: { workItemId, ...(source === 'independent' && { independent: true }), capability, task: 'Work', delegationId: 'delegation', briefing: 'Plan' },
    result: { status: 'returned', delivery: { id: `delivery:${workItemId}`, task: 'Work', text: 'Delivery',
      scope: { lane: `capability:${capability}`, runId: 'run', taskId: 'trace', delegationId: 'delegation' } } } })];
}

test('projects business progress and derives active execution from Root messages', () => {
  const plan = projectCurrentPlan({ runSupervisorState: { goal: 'Inspect and verify.', plan: [
    { id: '1', capability: 'general', objective: 'Understand', status: 'completed' },
    { id: '2', capability: 'explore', objective: 'Inspect', status: 'pending' },
    { id: '3', capability: 'browser', objective: 'Verify', status: 'pending' },
  ] }, messages: [...execution('2', 'explore')] });
  assert.deepEqual(plan?.items.map((task) => [task.id, task.status]), [['1', 'completed'], ['2', 'active'], ['3', 'pending']]);
  assert.equal(projectCurrentPlan({ runSupervisorState: { plan: [
    { id: '1', capability: 'general', objective: 'Review delivery', status: 'pending' },
  ] }, messages: [...execution('1', 'general')] })?.items[0].status, 'active');
});

test('completed A and pending B survive the gap and remain displayable from the saved snapshot', () => {
  const state = { runSupervisorState: { goal: 'Prepare and publish.', plan: [
    { id: '1', capability: 'general', objective: 'Prepare', status: 'completed' },
    { id: '2', capability: 'general', objective: 'Publish', status: 'pending' },
  ] } };
  assert.deepEqual(projectCurrentPlan(state)?.items.map((task) => task.status), ['completed', 'pending']);
  assert.deepEqual(projectCurrentPlan({ ...state, runId: 'next-run' }), projectCurrentPlan(state));
});

test('a pending plan renders without an active execution and empty states clear the panel', () => {
  assert.equal(projectCurrentPlan({ runSupervisorState: { plan: [
    { id: '1', capability: 'general', objective: 'Draft', status: 'pending' },
  ] } })?.items.length, 1);
  for (const state of [{}, null, { runSupervisorState: { plan: [] } }]) assert.equal(projectCurrentPlan(state), null);
});

test('keeps identifiers exact and normalizes display text', () => {
  assert.deepEqual(projectCurrentPlan({ runSupervisorState: { plan: [
    { id: ' id ', capability: ' explore ', objective: ' Inspect ', status: 'pending' },
  ] }, messages: [...execution(' id ', 'explore')] })?.items, [{ id: ' id ', capability: 'explore', task: 'Inspect', status: 'active' }]);
});

test('excludes superseded and malformed tasks and ignores private execution messages', () => {
  const plan = projectCurrentPlan({ runSupervisorState: { plan: [
    { id: 'old', capability: 'general', objective: 'Old task', status: 'superseded' },
    { id: 'new', capability: 'writer', objective: 'New task', status: 'pending' },
    { id: 'invalid', task: 'Missing capability', status: 'pending' },
    { id: 'unknown', capability: 'general', objective: 'Bad status', status: 'finished' },
  ] }, messages: [null, { content: 'This is not a plan.' }, ...execution('new', 'writer', 'supervisor'), ...execution('new', 'general')] });
  assert.deepEqual(plan?.items, [{ id: 'new', capability: 'writer', task: 'New task', status: 'pending' }]);
});

test('compares plans structurally to avoid duplicate transport events', () => {
  const plan = { items: [{ id: '1', capability: 'general', task: 'Plan', status: 'active' as const }] };
  assert.equal(currentPlansEqual(plan, { items: [{ ...plan.items[0] }] }), true);
  assert.equal(currentPlansEqual(plan, null), false);
});

test('native pending handoff marks only its matching plan item active, including interrupted execution', () => {
  const identity = { runId: 'run', taskId: 'trace', toolCallId: 'call:a', goal: 'Deliver work', origin: { source: 'plan' } };
  const item = { id: 'a', capability: 'general', objective: 'Inspect' };
  const runPendingDelegation = { ...identity, item, briefing: 'Plan' };
  const state = { runId: 'run', taskId: 'trace', runPendingDelegation, runSupervisorState: { plan: [
    { id: 'a', capability: 'general', objective: 'Inspect', status: 'pending' },
    { id: 'b', capability: 'general', objective: 'Report', status: 'pending' },
  ] }, messages: [execution('a', 'general')[0]] };
  assert.deepEqual(projectCurrentPlan(state)?.items.map(item => item.status), ['active', 'pending']);
  for (const mismatched of [
    { ...state, runId: 'other' },
    { ...state, taskId: 'other' },
    { ...state, runPendingDelegation: null },
    { ...state, runPendingDelegation: { ...runPendingDelegation, toolCallId: 'other' } },
    { ...state, runPendingDelegation: { ...runPendingDelegation, item: { ...item, id: 'other-item' } } },
  ]) assert.deepEqual(projectCurrentPlan(mismatched)?.items.map(item => item.status), ['pending', 'pending']);
  const independent = execution('a', 'general', undefined, 'independent');
  for (const messages of [[independent[0]], independent]) {
    assert.deepEqual(projectCurrentPlan({ ...state, messages, runPendingDelegation: {
      ...runPendingDelegation, origin: { source: 'independent' },
    } })?.items.map(item => item.status), ['pending', 'pending']);
  }

  const oldState = { ...state, runPendingDelegation: null };
  const oldItemCall = new AIMessage({ content: '', additional_kwargs: { pinpawo: { runId: 'run', taskId: 'trace', source: 'supervisor' } },
    tool_calls: [{ id: 'call:a', name: 'delegate_capability', args: { item, briefing: 'Plan' } }] });
  assert.deepEqual(projectCurrentPlan({ ...oldState, messages: [oldItemCall], runPendingDelegation: identity })?.items.map(item => item.status),
    ['active', 'pending']);
  const oldCall = { id: 'call:a', name: 'delegate_capability', args: {
    item: { id: 'a', capability: 'general', objective: 'Inspect' }, briefing: 'Plan', goal: 'Deliver work', origin: { source: 'plan' },
  } };
  const trusted = new AIMessage({ content: '', additional_kwargs: { pinpawo: { runId: 'run', taskId: 'trace', source: 'supervisor' } },
    tool_calls: [oldCall] });
  assert.deepEqual(projectCurrentPlan({ ...oldState, messages: [trusted] })?.items.map(item => item.status), ['active', 'pending']);
  const untrusted = new AIMessage({ content: '', additional_kwargs: { pinpawo: { runId: 'run', taskId: 'trace' } }, tool_calls: [oldCall] });
  assert.deepEqual(projectCurrentPlan({ ...oldState, messages: [untrusted] })?.items.map(item => item.status), ['pending', 'pending']);
  const legacy = new AIMessage({ content: '', additional_kwargs: { pinpawo: { runId: 'run', taskId: 'trace', source: 'supervisor' } },
    tool_calls: [{ id: 'legacy', name: 'delegate_capability', args: { briefing: 'Inspect the current plan item.' } }] });
  assert.deepEqual(projectCurrentPlan({ ...oldState, messages: [legacy] })?.items.map(item => item.status), ['pending', 'pending']);
});
