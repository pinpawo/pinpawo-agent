import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { readCapabilityExecutionPairs } from '../agent/orchestrator/executionMessages';
import { createCapabilityExecutionMessage, createDeliveryResult, createRejectedCapabilityExecutionMessage, withDeliveryCalls } from './index';

test('delivery fixtures use the supplied work identity or default to their delegation identity', () => {
  const data = { sourceLane: 'capability:general' as const, delegationId: 'delegation', runId: 'run',
    deliveryId: 'delivery', task: 'Inspect.', result: 'Done.', createdAt: '2026-06-01T00:00:00Z' };
  for (const [message, id] of [[createDeliveryResult(data), 'delegation'],
    [createDeliveryResult({ ...data, workItemId: 'explicit' }), 'explicit']] as const) {
    const [pair] = readCapabilityExecutionPairs(withDeliveryCalls([message]));
    assert.ok(pair.record.kind === 'executed');
    assert.equal(pair.record.execution.workItemId, id);
    assert.deepEqual(pair.call.args, { briefing: pair.record.execution.briefing });
    assert.equal(pair.metadata.source, 'supervisor');
    assert.equal(pair.record.goal, pair.record.execution.task);
  }
});

test('an empty execution briefing yields empty native arguments and preserves an explicit execution goal', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', goal: 'Finish the audit.', metadata: { runId: 'run', taskId: 'trace' },
    execution: { workItemId: 'item', delegationId: 'delegation', capability: 'general', task: 'Inspect.', briefing: '' },
    result: { status: 'missing_deliverable', delivery: null } });
  const [pair] = readCapabilityExecutionPairs(withDeliveryCalls([message]));
  assert.deepEqual(pair.call.args, {});
  assert.equal(pair.record.goal, 'Finish the audit.');
});

test('public fixtures pair rejected and bare delegate receipts without a supplied request', () => {
  const metadata = { runId: 'run', taskId: 'trace' };
  const rejected = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: 'plan-item',
    goal: 'Review the plan.', content: 'Unavailable.', metadata });
  const explicit = createRejectedCapabilityExecutionMessage({ callId: 'other', workItemId: 'independent-item',
    independent: true, goal: 'Independent goal.', content: 'Unavailable.', metadata });
  for (const [message, id] of [[rejected, 'plan-item'], [explicit, 'independent-item']] as const) {
    const [pair] = readCapabilityExecutionPairs(withDeliveryCalls([message]));
    assert.ok(pair.record.kind === 'rejected');
    assert.equal(pair.record.workItemId, id);
    assert.equal(pair.resultMessage, message);
    assert.equal(pair.record.goal, message === explicit ? 'Independent goal.' : 'Review the plan.');
    assert.equal(pair.metadata.source, 'supervisor');
  }
  const bare = new ToolMessage({ name: 'delegate_capability', tool_call_id: 'bare', content: 'Recorded.' });
  const [request, result] = withDeliveryCalls([bare]);
  assert.ok(AIMessage.isInstance(request));
  assert.deepEqual(request.tool_calls?.map(({ id, args }) => ({ id, args })), [{ id: 'bare', args: { briefing: 'Fixture plan' } }]);
  assert.equal(result, bare);
});
