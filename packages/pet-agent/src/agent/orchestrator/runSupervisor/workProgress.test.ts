import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { createCapabilityExecutionMessage, createRejectedCapabilityExecutionMessage } from '../executionMessages';
import type { RunSupervisorState, SupervisorPlanItem } from './state';
import { buildWorkProgress } from './workProgress';

const scope = { runId: 'current-run', taskId: 'current-task' };
const earlierScope = { runId: 'earlier-run', taskId: 'earlier-task' };
const first = { id: 'first', capability: 'inspect', objective: 'Inspect the evidence.', status: 'pending' } as const;
const second = { id: 'second', capability: 'review', objective: 'Review the findings.', status: 'pending' } as const;
const third = { id: 'third', capability: 'report', objective: 'Publish the report.', status: 'pending' } as const;

function plan(...items: SupervisorPlanItem[]): RunSupervisorState {
  return { runId: scope.runId, goal: 'Verify the change.', plan: items };
}

function progress(snapshot: RunSupervisorState | null, messages: readonly BaseMessage[] = []) {
  return buildWorkProgress({ plan: snapshot, messages, ...scope });
}

function executionPair(item: SupervisorPlanItem, callId: string,
  status: 'returned' | 'missing_deliverable' | 'rejected', metadata = scope) {
  const { id, capability, objective } = item;
  const briefing = 'Use the checked evidence.';
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: callId, name: 'delegate_capability', type: 'tool_call',
    args: { item: { id, capability, objective }, goal: 'Verify the change.', briefing, origin: { source: 'plan' } },
  }] }), { ...metadata, source: 'supervisor' });
  if (status === 'rejected') return [call, createRejectedCapabilityExecutionMessage({
    callId, workItemId: id, content: 'Capability is unavailable.', metadata,
  })] as const;

  const delegationId = `delegation-${callId}`;
  const delivery = status === 'returned' ? {
    id: `delivery-${callId}`, task: objective, text: 'Verified the evidence.',
    scope: { ...metadata, delegationId, lane: `capability:${capability}` as const },
  } : null;
  return [call, createCapabilityExecutionMessage({
    callId, metadata, execution: { workItemId: id, delegationId, capability, task: objective, briefing },
    result: { status, delivery },
  })] as const;
}

function planConfirmation(snapshot: RunSupervisorState) {
  const metadata = { ...scope, lane: 'supervisor' as const };
  const id = 'submit-plan';
  const name = 'submit_work';
  const tasks = snapshot.plan.map(({ capability, objective }) => ({ capability, objective }));
  return [
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id, name, type: 'tool_call', args: { source: 'plan', tasks },
    }] }), metadata),
    setAgentMessageMetadata(new ToolMessage({ name, tool_call_id: id, content: JSON.stringify({ plan: snapshot }) }), metadata),
  ] as const;
}

test('progress is absent before there is an established plan for this run', () => {
  for (const snapshot of [null, plan(), { ...plan(first), runId: earlierScope.runId }]) {
    assert.equal(progress(snapshot, executionPair(first, 'earlier', 'returned', earlierScope)), null);
  }
});

test('progress identifies the unexecuted current item and preserves remaining plan order', () => {
  const snapshot = plan(first, third, second);
  assert.deepEqual(progress(snapshot), {
    total: 3, accepted: 0, executed: 0, awaitingAcceptance: 0,
    current: { capability: first.capability, objective: first.objective, delivery: null },
    remaining: [
      { capability: third.capability, objective: third.objective },
      { capability: second.capability, objective: second.objective },
    ],
  });
});

test('only a visible confirmation of the current plan makes repeating remaining work unnecessary', () => {
  const snapshot = plan(first, second, third);
  const remaining = progress(snapshot)?.remaining;
  const [request, result] = planConfirmation(snapshot);
  assert.deepEqual(progress(snapshot, [request, result])?.remaining, []);
  assert.deepEqual(progress(snapshot, [result])?.remaining, remaining);
  assert.deepEqual(progress(snapshot, planConfirmation(plan(first, third, second)))?.remaining, remaining);
});

test('pre-execution rejection, unpaired calls and orphaned receipts provide no execution evidence', () => {
  const [request] = executionPair(first, 'unpaired-call', 'returned');
  const [, result] = executionPair(first, 'unpaired-receipt', 'returned');
  assert.deepEqual(progress(plan(first), [
    ...executionPair(first, 'rejected', 'rejected'), request, result,
  ]), {
    total: 1, accepted: 0, executed: 0, awaitingAcceptance: 0,
    current: { capability: first.capability, objective: first.objective, delivery: null }, remaining: [],
  });
});

test('the latest actual outcome determines whether the current item awaits acceptance', () => {
  const snapshot = plan(first);
  const success = executionPair(first, 'succeeded', 'returned');
  const failedRetry = executionPair(first, 'no-delivery', 'missing_deliverable');
  assert.deepEqual(progress(snapshot, [...success, ...failedRetry]), {
    total: 1, accepted: 0, executed: 1, awaitingAcceptance: 0,
    current: { capability: first.capability, objective: first.objective, delivery: null }, remaining: [],
  });
  assert.deepEqual(progress(snapshot, [...success, ...failedRetry, ...executionPair(first, 'returned-again', 'returned')]), {
    total: 1, accepted: 0, executed: 1, awaitingAcceptance: 1,
    current: { capability: first.capability, objective: first.objective, delivery: 'current' }, remaining: [],
  });
});

test('continued work can use earlier delivery for the same item and counts each still relevant item once', () => {
  const completed = { ...first, status: 'completed' as const };
  const superseded = { ...second, status: 'superseded' as const };
  const unrelated = { ...third, id: 'similar-other-item' };
  const snapshot = plan(completed, superseded, third);
  assert.deepEqual(progress(snapshot, [
    ...executionPair(completed, 'accepted', 'returned', earlierScope),
    ...executionPair(superseded, 'replaced', 'returned', earlierScope),
    ...executionPair(third, 'first-attempt', 'missing_deliverable', earlierScope),
    ...executionPair(third, 'older-delivery', 'returned', earlierScope),
    ...executionPair(unrelated, 'unrelated', 'returned'),
    ...executionPair(third, 'refused-retry', 'rejected'),
  ]), {
    total: 2, accepted: 1, executed: 2, awaitingAcceptance: 1,
    current: { capability: third.capability, objective: third.objective, delivery: 'earlier' }, remaining: [],
  });
});
