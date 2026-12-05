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

function invocation(args: Record<string, unknown> = {},
  requestMetadata: typeof metadata & { source?: string } = { ...metadata, source: 'supervisor' },
) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args,
  }] }), requestMetadata);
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
  const request = invocation({ briefing: execution.briefing });
  const [settled] = readCapabilityExecutions([request, message]);
  assert.equal(settled.call.id, 'call');
  assert.deepEqual(settled.call.args, { briefing: execution.briefing });
  assert.ok(AIMessage.isInstance(request));
  assert.deepEqual(request.tool_calls?.[0]?.args, { briefing: execution.briefing });
  assert.deepEqual(settled.work, work);
  assert.equal(settled.source, 'plan');
  assert.equal(settled.goal, goal);
  assert.equal(settled.result.delivery?.text, 'Report prepared.');
});

test('independent results are evidence for their paired work and cannot satisfy Plan review', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, independent: true }, result, metadata, goal });
  const messages = [invocation({ briefing: 'A model-supplied alternative.' }), message];
  const [settled] = readCapabilityExecutions(messages);
  assert.equal(settled.source, 'independent');
  assert.deepEqual(settled.work, work);
  assert.equal(currentIndependentReceipt(messages, 'run', 'task')?.workItemId, execution.workItemId);
  assert.deepEqual(executionsForPlanItem({ messages }, execution.workItemId), []);
});

test('executed work can have an empty internal briefing even when the native call omits briefing', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, briefing: '' }, result, metadata, goal });
  const [settled] = readCapabilityExecutions([invocation(), message]);
  assert.deepEqual(settled.call.args, {});
  assert.deepEqual(settled.work, { ...work, briefing: '' });
});

test('settled work checks historical item identity and current request scope', () => {
  const otherItem = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, workItemId: 'another-item' }, result, metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation(work, metadata), otherItem]), /work item or origin does not match its call/);
  const otherTask = createCapabilityExecutionMessage({ callId: 'call', execution, result,
    metadata: { ...metadata, taskId: 'another-task' }, goal });
  assert.throws(() => readCapabilityExecutions([invocation(), otherTask]), /task does not match its call/);
  const wrongScope = createCapabilityExecutionMessage({ callId: 'call', execution,
    result: { ...result, delivery: { ...result.delivery, scope: { ...result.delivery.scope, delegationId: 'another-delegation' } } },
    metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation(), wrongScope]), /delivery scope does not match its delegation/);
  const otherRun = createCapabilityExecutionMessage({ callId: 'call', execution, result,
    metadata: { ...metadata, runId: 'another-run' }, goal });
  assert.deepEqual(readCapabilityExecutions([invocation(), otherRun]), []);
});

test('historical accepted calls supply a missing goal and still agree with their receipt on origin', () => {
  const oldReceipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  const newReceipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  const oldArgs = historicalArgs();
  assert.deepEqual(readCapabilityExecutions([invocation(oldArgs, metadata), oldReceipt])[0]?.work, work);
  assert.equal(readCapabilityExecutions([invocation(oldArgs, metadata), oldReceipt])[0]?.goal, oldArgs.goal);
  assert.equal(readCapabilityExecutions([invocation(oldArgs, metadata), newReceipt])[0]?.goal, goal);
  assert.deepEqual(readCapabilityExecutions([invocation(work, metadata), newReceipt])[0]?.work, work);
  assert.throws(() => readCapabilityExecutions([invocation({ ...oldArgs, dispatch: true }), newReceipt]), /work item or origin does not match its call/);
  assert.throws(() => readCapabilityExecutions([invocation(historicalArgs('independent')), oldReceipt]), /work item or origin does not match its call/);
  assert.throws(() => readCapabilityExecutions([invocation(work, metadata), oldReceipt]), /receipt does not record the work goal/);
  assert.throws(() => readCapabilityExecutions([invocation(), oldReceipt]), /receipt does not record the work goal/);
});

test('Plan evidence requires the current request and receipt shapes', () => {
  const { workItemId, ...facts } = execution;
  const legacyExecution = { ...facts, planItemId: workItemId };
  const oldReceipt = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: JSON.stringify(result), status: 'success', artifact: { kind: 'executed', execution: legacyExecution, result } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation({ briefing: execution.briefing }), oldReceipt]), /artifact is not an execution record/);
  const oldRejection = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: 'Capability unavailable.', status: 'error', artifact: { kind: 'rejected' } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation(), oldRejection]), /artifact is not an execution record/);
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation({ briefing: execution.briefing }, metadata), receipt]), /request was not sent by Supervisor/);
  assert.throws(() => readCapabilityExecutions([invocation({ briefing: ' ' }), receipt]), /work item or origin does not match its call/);
});

test('rejected independent work settles its item without becoming execution evidence', () => {
  const message = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true, goal });
  const messages = [invocation(), message];
  assert.deepEqual(currentIndependentReceipt(messages, 'run', 'task'), {
    workItemId: execution.workItemId, record: { kind: 'rejected', workItemId: execution.workItemId, independent: true, goal },
  });
  const [pair] = readCapabilityExecutionPairs(messages);
  assert.equal(pair?.source, 'independent');
  assert.equal(pair?.goal, goal);
  assert.equal(Object.hasOwn(pair, 'work'), false);
  assert.deepEqual(readCapabilityExecutions(messages), []);
  const oldArgs = historicalArgs('independent');
  const oldReceipt = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true });
  assert.equal(readCapabilityExecutionPairs([invocation(oldArgs), oldReceipt])[0]?.goal, oldArgs.goal);
  assert.equal(currentIndependentReceipt(messages, 'another-run', 'task'), undefined);
  assert.throws(() => currentIndependentReceipt([message], 'run', 'task'), /no matching current request/);
  const mismatched = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: 'another-item',
    content: 'Capability unavailable.', metadata, independent: true, goal });
  assert.throws(() => currentIndependentReceipt([invocation(work), mismatched], 'run', 'task'), /work item or origin does not match its call/);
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
