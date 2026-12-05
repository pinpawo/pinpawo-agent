import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../messages';
import {
  createCapabilityExecutionMessage,
  createRejectedCapabilityExecutionMessage,
  currentIndependentReceipt,
  executionsForPlanItem,
  readCapabilityExecutionPairs,
  readCapabilityExecutionRecord,
  readCapabilityExecutions,
  readCapabilityWorkArgs,
} from './executionMessages';

const execution = { workItemId: 'item', delegationId: 'delegation', capability: 'general',
  task: 'Prepare a report.', briefing: 'Prepare the requested report.' };
const metadata = { runId: 'run', taskId: 'task', delegationId: execution.delegationId };
const result = { status: 'returned' as const, delivery: { id: 'delivery', task: execution.task, text: 'Report prepared.',
  scope: { lane: 'capability:general' as const, ...metadata } } };
const goal = 'Deliver the verified report.';
const work = {
  item: { id: execution.workItemId, capability: execution.capability, objective: execution.task },
  briefing: execution.briefing,
};

function invocation(args: Record<string, unknown> = work) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args,
  }] }), metadata);
}

function historicalArgs(source: 'plan' | 'independent' = 'plan') {
  return { ...work, goal: 'Earlier confirmed work goal.', origin: { source } };
}

test('delegation records round-trip the trusted goal, current result and native call identity', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  assert.deepEqual(JSON.parse(message.content as string), result);
  const record = readCapabilityExecutionRecord(message);
  assert.equal(record?.kind, 'executed');
  if (record?.kind !== 'executed') throw new Error('Expected an execution record.');
  assert.deepEqual(record.execution, execution);
  assert.deepEqual(record.result, result);
  assert.equal(record.goal, goal);
  const [settled] = readCapabilityExecutions([invocation(), message]);
  assert.equal(settled.call.id, 'call');
  assert.deepEqual(settled.call.args, work);
  assert.deepEqual(settled.work, work);
  assert.equal(settled.source, 'plan');
  assert.equal(settled.goal, goal);
  assert.equal(settled.result.delivery?.text, 'Report prepared.');
});

test('independent results are evidence for their paired work and cannot satisfy Plan review', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, independent: true }, result, metadata, goal });
  const messages = [invocation(), message];
  assert.equal(readCapabilityExecutions(messages)[0]?.source, 'independent');
  assert.equal(currentIndependentReceipt(messages, 'run', 'task')?.workItemId, execution.workItemId);
  assert.deepEqual(executionsForPlanItem({ messages }, execution.workItemId), []);
});

test('settled work checks the submitted item identity and the recorded task', () => {
  const otherItem = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, workItemId: 'another-item' }, result, metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation(), otherItem]), /work item or origin does not match its call/);
  const otherTask = createCapabilityExecutionMessage({ callId: 'call', execution, result,
    metadata: { ...metadata, taskId: 'another-task' }, goal });
  assert.throws(() => readCapabilityExecutions([invocation(), otherTask]), /task does not match its call/);
});

test('historical accepted calls supply a missing goal and still agree with their receipt on origin', () => {
  const oldReceipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  const newReceipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  const oldArgs = historicalArgs();
  assert.deepEqual(readCapabilityWorkArgs(oldArgs), work);
  assert.deepEqual(readCapabilityWorkArgs(work), work);
  assert.equal(readCapabilityWorkArgs({ ...oldArgs, dispatch: true }), null);
  assert.equal(readCapabilityExecutions([invocation(oldArgs), oldReceipt])[0]?.goal, oldArgs.goal);
  assert.equal(readCapabilityExecutions([invocation(oldArgs), newReceipt])[0]?.goal, goal);
  assert.throws(() => readCapabilityExecutions([invocation(historicalArgs('independent')), oldReceipt]), /work item or origin does not match its call/);
  assert.throws(() => readCapabilityExecutions([invocation(), oldReceipt]), /receipt does not record the work goal/);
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
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  assert.throws(() => readCapabilityExecutions([call, receipt]), /work item or origin does not match its call/);
});

test('rejected independent work settles its item without becoming execution evidence', () => {
  const message = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true, goal });
  const messages = [invocation(), message];
  assert.deepEqual(currentIndependentReceipt(messages, 'run', 'task'), {
    workItemId: execution.workItemId, record: { kind: 'rejected', workItemId: execution.workItemId, independent: true, goal },
  });
  assert.equal(readCapabilityExecutionPairs(messages)[0]?.source, 'independent');
  assert.equal(readCapabilityExecutionPairs(messages)[0]?.goal, goal);
  assert.deepEqual(readCapabilityExecutions(messages), []);
  const oldArgs = historicalArgs('independent');
  const oldReceipt = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true });
  assert.equal(readCapabilityExecutionPairs([invocation(oldArgs), oldReceipt])[0]?.goal, oldArgs.goal);
  assert.equal(currentIndependentReceipt(messages, 'another-run', 'task'), undefined);
  assert.throws(() => currentIndependentReceipt([message], 'run', 'task'), /no matching current request/);
  const mismatched = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: 'another-item',
    content: 'Capability unavailable.', metadata, independent: true, goal });
  assert.throws(() => currentIndependentReceipt([messages[0], mismatched], 'run', 'task'), /work item or origin does not match its call/);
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
