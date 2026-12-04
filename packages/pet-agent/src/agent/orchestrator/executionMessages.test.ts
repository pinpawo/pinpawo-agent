import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../messages';
import {
  createCapabilityExecutionMessage,
  createRejectedCapabilityExecutionMessage,
  currentIndependentReceipt,
  executionsForPlanItem,
  readCapabilityExecutionRecord,
  readCapabilityExecutions,
} from './executionMessages';

const execution = { workItemId: 'item', delegationId: 'delegation', capability: 'general',
  task: 'Prepare a report.', briefing: 'Prepare the requested report.' };
const metadata = { runId: 'run', taskId: 'task', delegationId: execution.delegationId };
const result = { status: 'returned' as const, delivery: { id: 'delivery', task: execution.task, text: 'Report prepared.',
  scope: { lane: 'capability:general' as const, ...metadata } } };

function invocation(source: 'plan' | 'independent' = 'plan') {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args: {
      item: { id: execution.workItemId, capability: execution.capability, objective: execution.task },
      goal: execution.task, briefing: execution.briefing, origin: { source },
    },
  }] }), metadata);
}

test('delegation records round-trip the current execution result and native call identity', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  assert.deepEqual(JSON.parse(message.content as string), result);
  const record = readCapabilityExecutionRecord(message);
  assert.equal(record?.kind, 'executed');
  if (record?.kind !== 'executed') throw new Error('Expected an execution record.');
  assert.deepEqual(record.execution, execution);
  assert.deepEqual(record.result, result);
  assert.equal(readCapabilityExecutions([invocation(), message])[0]?.result.delivery?.text, 'Report prepared.');
});

test('independent results are evidence for their paired work and cannot satisfy Plan review', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, independent: true }, result, metadata });
  const messages = [invocation('independent'), message];
  assert.equal(currentIndependentReceipt(messages, 'run', 'task')?.workItemId, execution.workItemId);
  assert.deepEqual(executionsForPlanItem({ messages }, execution.workItemId), []);
});

test('normalized calls must agree with their receipt on work item and origin', () => {
  for (const mismatched of [{ ...execution, workItemId: 'another-item' }, { ...execution, independent: true as const }]) {
    const message = createCapabilityExecutionMessage({ callId: 'call', execution: mismatched, result, metadata });
    assert.throws(() => readCapabilityExecutions([invocation(), message]), /work item or origin does not match its call/);
  }
});

test('Plan evidence requires the current request and receipt shapes', () => {
  const { workItemId, ...facts } = execution;
  const legacyExecution = { ...facts, planItemId: workItemId };
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args: { briefing: execution.briefing },
  }] }), metadata);
  const oldReceipt = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: JSON.stringify(result), status: 'success', artifact: { kind: 'executed', execution: legacyExecution, result } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation(), oldReceipt]), /artifact is not an execution record/);
  const oldRejection = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: 'Capability unavailable.', status: 'error', artifact: { kind: 'rejected' } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation(), oldRejection]), /artifact is not an execution record/);
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  assert.throws(() => readCapabilityExecutions([call, receipt]), /work item or origin does not match its call/);
});

test('rejected independent work settles its item without becoming execution evidence', () => {
  const message = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true });
  const messages = [invocation('independent'), message];
  assert.deepEqual(currentIndependentReceipt(messages, 'run', 'task'), {
    workItemId: execution.workItemId, record: { kind: 'rejected', workItemId: execution.workItemId, independent: true },
  });
  assert.deepEqual(readCapabilityExecutions(messages), []);
  assert.equal(currentIndependentReceipt(messages, 'another-run', 'task'), undefined);
  const mismatched = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: 'another-item',
    content: 'Capability unavailable.', metadata, independent: true });
  assert.throws(() => currentIndependentReceipt([messages[0], mismatched], 'run', 'task'), /no matching current request/);
});

test('execution records reject malformed fields and unknown result properties', () => {
  for (const invalid of [{ ...result, status: 'unknown' },
    { ...result, delivery: { ...result.delivery, text: ' ' } },
    { ...result, unexpected: true }]) {
    const message = new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call', status: 'success',
      content: 'Invalid.', artifact: { kind: 'executed', execution, result: invalid } });
    assert.throws(() => readCapabilityExecutionRecord(message), /Corrupted delegate_capability record/);
  }
});
