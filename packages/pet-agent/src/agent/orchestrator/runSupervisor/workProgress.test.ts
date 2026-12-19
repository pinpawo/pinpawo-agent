import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { createCapabilityExecutionMessage } from '../executionMessages';
import { createContextCompactionMessage } from '../contextCompaction';
import type { RunSupervisorState, SupervisorPlanItem } from './state';
import { buildWorkProgress } from './workProgress';

const scope = { runId: 'current-run' };
const earlierScope = { runId: 'earlier-run' };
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
  status: 'returned' | 'missing_deliverable', metadata = scope) {
  const { id, capability, objective } = item;
  const briefing = 'Use the checked evidence.';
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: callId, name: 'delegate_capability', type: 'tool_call',
    args: { briefing },
  }] }), { ...metadata, source: 'supervisor' });
  const delegationId = `delegation-${callId}`;
  const delivery = status === 'returned' ? {
    id: `delivery-${callId}`, task: objective, text: 'Verified the evidence.',
    scope: { ...metadata, delegationId, lane: `capability:${capability}` as const },
  } : null;
  return [call, createCapabilityExecutionMessage({
    callId, goal: 'Verify the change.', metadata, execution: { workItemId: id, delegationId, capability, task: objective, briefing },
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

test('progress identifies the first pending item and preserves remaining plan order', () => {
  const snapshot = plan(first, third, second);
  assert.deepEqual(progress(snapshot), {
    total: 3, completed: 0,
    current: { capability: first.capability, objective: first.objective },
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

test('progress is unchanged by attempts, missing results or replacing history with a summary', () => {
  const snapshot = plan({ ...first, status: 'completed' }, { ...second, status: 'superseded' }, third);
  const expected = {
    total: 2, completed: 1,
    current: { capability: third.capability, objective: third.objective }, remaining: [],
  };
  const earlier = executionPair(third, 'previous', 'returned', earlierScope);
  const retry = executionPair(third, 'retry', 'missing_deliverable');
  for (const messages of [[], earlier, [...earlier, ...retry], [createContextCompactionMessage('Earlier work.', 4)]]) {
    assert.deepEqual(progress(snapshot, messages), expected);
  }
});

test('the plan can be complete without a per-item execution history', () => {
  assert.deepEqual(progress(plan({ ...first, status: 'completed' })), {
    total: 1, completed: 1, current: null, remaining: [],
  });
});
