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
const metadata = { runId: 'run', delegationId: execution.delegationId };
const result = { status: 'returned' as const, delivery: { id: 'delivery', task: execution.task, text: 'Report prepared.',
  scope: { lane: 'capability:general' as const, ...metadata } } };
const goal = 'Deliver the verified report.';
const legacyWorkArgs = {
  item: { id: execution.workItemId, capability: execution.capability, objective: execution.task },
  briefing: execution.briefing,
};

function invocation(args: Record<string, unknown> = { briefing: execution.briefing },
  requestMetadata: typeof metadata & { source?: string } = { ...metadata, source: 'supervisor' },
) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args,
  }] }), requestMetadata);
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
  const otherCall = createCapabilityExecutionMessage({ callId: 'other-call', execution, result, metadata, goal });
  assert.deepEqual(readCapabilityExecutions([request, otherCall]), []);
  const [settled] = readCapabilityExecutions([request, message]);
  assert.equal(settled.call.id, 'call');
  assert.deepEqual(settled.call.args, { briefing: execution.briefing });
  assert.ok(AIMessage.isInstance(request));
  assert.deepEqual(request.tool_calls?.[0]?.args, { briefing: execution.briefing });
  assert.deepEqual(settled.execution, execution);
  assert.equal(settled.source, 'plan');
  assert.equal(settled.goal, goal);
  assert.equal(settled.result.delivery?.text, 'Report prepared.');
});

test('a settled receipt with retired storage metadata still supplies its public result', () => {
  const artifact = { kind: 'executed', execution, result, goal };
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  assert.deepEqual(message.artifact, artifact);
  message.artifact = { ...artifact, checkpointNamespace: 'retired-child-reference',
    result: { ...result, delivery: { ...result.delivery, scope: { ...result.delivery.scope, taskId: 'retired-task' } } },
  };
  setAgentMessageMetadata(message, { taskId: 'retired-task' });

  const [pair] = readCapabilityExecutionPairs([invocation(), message]);
  assert.deepEqual(pair.record, artifact);
  assert.equal(pair.record.kind === 'executed' && pair.record.result.delivery?.text, result.delivery.text);
});

test('the same provider call ID in two runs never crosses execution receipts', () => {
  const first = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  const nextMetadata = { ...metadata, runId: 'next-run', delegationId: 'next-delegation' };
  const next = createCapabilityExecutionMessage({ callId: 'call', goal,
    execution: { ...execution, delegationId: nextMetadata.delegationId, independent: true },
    result: { ...result, delivery: { ...result.delivery, text: 'New result',
      scope: { lane: 'capability:general', ...nextMetadata } } }, metadata: nextMetadata });
  const messages = [invocation(), first, invocation({}, { ...nextMetadata, source: 'supervisor' }), next];
  assert.deepEqual(readCapabilityExecutions(messages).map(({ result }) => result.delivery?.text),
    ['Report prepared.', 'New result']);
  assert.equal(currentIndependentReceipt(messages, 'run'), undefined);
  assert.equal(currentIndependentReceipt(messages, 'next-run')?.workItemId, execution.workItemId);
});

test('independent results are evidence for their paired work and cannot satisfy Plan review', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, independent: true }, result, metadata, goal });
  const messages = [invocation(), message];
  const [settled] = readCapabilityExecutions(messages);
  assert.equal(settled.source, 'independent');
  assert.deepEqual(settled.execution, { ...execution, independent: true });
  assert.equal(currentIndependentReceipt(messages, 'run')?.workItemId, execution.workItemId);
  assert.deepEqual(executionsForPlanItem({ messages }, execution.workItemId), []);
});

test('executed work can have an empty internal briefing even when the native call omits briefing', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, briefing: '' }, result, metadata, goal });
  const [settled] = readCapabilityExecutions([invocation({}), message]);
  assert.deepEqual(settled.call.args, {});
  assert.equal(settled.execution.briefing, '');
});

test('settled work validates request and delivery scope', () => {
  const wrongScope = createCapabilityExecutionMessage({ callId: 'call', execution,
    result: { ...result, delivery: { ...result.delivery, scope: { ...result.delivery.scope, delegationId: 'another-delegation' } } },
    metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation(), wrongScope]), /delivery scope does not match its delegation/);
  const otherRun = createCapabilityExecutionMessage({ callId: 'call', execution, result,
    metadata: { ...metadata, runId: 'another-run' }, goal });
  assert.deepEqual(readCapabilityExecutions([invocation(), otherRun]), []);
});

test('Plan evidence requires the current request and receipt shapes', () => {
  const { workItemId, ...facts } = execution;
  const legacyExecution = { ...facts, planItemId: workItemId };
  const oldReceipt = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: JSON.stringify(result), status: 'success', artifact: { kind: 'executed', execution: legacyExecution, result, goal } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation({ briefing: execution.briefing }), oldReceipt]), /artifact is not an execution record/);
  const oldRejection = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: 'Capability unavailable.', status: 'error', artifact: { kind: 'rejected', goal } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation(), oldRejection]), /artifact is not an execution record/);
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata, goal });
  assert.throws(() => readCapabilityExecutions([invocation({ briefing: execution.briefing }, metadata), receipt]), /request was not sent by Supervisor/);
  for (const args of [{ briefing: ' ' }, legacyWorkArgs]) {
    assert.throws(() => readCapabilityExecutions([invocation(args), receipt]), /Corrupted delegate_capability record/);
  }
});

test('rejected independent work settles its item without becoming execution evidence', () => {
  const message = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata, independent: true, goal });
  const messages = [invocation(), message];
  assert.deepEqual(currentIndependentReceipt(messages, 'run'), {
    workItemId: execution.workItemId, record: { kind: 'rejected', workItemId: execution.workItemId, independent: true, goal },
  });
  const [pair] = readCapabilityExecutionPairs(messages);
  assert.equal(pair?.source, 'independent');
  assert.equal(pair?.goal, goal);
  assert.deepEqual(readCapabilityExecutions(messages), []);
  assert.equal(currentIndependentReceipt(messages, 'another-run'), undefined);
  assert.throws(() => currentIndependentReceipt([message], 'run'), /no matching current request/);
});

test('execution records reject malformed fields and unknown result properties', () => {
  for (const invalid of [{ ...result, status: 'unknown' },
    { ...result, delivery: { ...result.delivery, text: ' ' } },
    { ...result, unexpected: true }]) {
    const message = new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call', status: 'success',
      content: 'Invalid.', artifact: { kind: 'executed', execution, result: invalid, goal } });
    assert.throws(() => readCapabilityExecutionRecord(message), /Corrupted delegate_capability record/);
  }
});

test('executed and rejected receipts require an explicit work goal in the artifact', () => {
  const messages = [
    new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call', status: 'success', content: JSON.stringify(result),
      artifact: { kind: 'executed', execution, result } }),
    new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call', status: 'error', content: 'Capability unavailable.',
      artifact: { kind: 'rejected', workItemId: execution.workItemId } }),
  ];
  for (const message of messages) {
    assert.throws(() => readCapabilityExecutionRecord(message), /artifact is not an execution record/);
  }
});

test('an error receipt for missing delivery still pairs with the execution', () => {
  const missing = { status: 'missing_deliverable' as const, delivery: null };
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result: missing, metadata, goal });
  assert.equal(message.status, 'error');
  const [settled] = readCapabilityExecutions([invocation(), message]);
  assert.deepEqual(settled.result, missing);
  assert.equal(settled.goal, goal);
});
