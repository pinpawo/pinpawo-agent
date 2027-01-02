import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../messages';
import {
  createCapabilityExecutionMessage,
  createRejectedCapabilityExecutionMessage,
  IncompatibleExecutionRecordError,
  readCapabilityExecutionPairs,
  readCapabilityExecutionRecord,
  readCapabilityExecutions,
} from './executionMessages';

const execution = { workItemId: 'item', delegationId: 'delegation', capability: 'general',
  task: 'Prepare a report.', briefing: 'Prepare the requested report.' };
const metadata = { runId: 'run', delegationId: execution.delegationId };
const result = { status: 'returned' as const, delivery: { task: execution.task, text: 'Report prepared.',
  scope: { lane: 'capability:general' as const, ...metadata } } };
const legacyWorkArgs = {
  item: { id: execution.workItemId, capability: execution.capability, objective: execution.task },
  briefing: execution.briefing,
};

function invocation(args: Record<string, unknown> = { item: execution.workItemId, briefing: execution.briefing },
  requestMetadata: typeof metadata & { source?: string } = { ...metadata, source: 'supervisor' },
) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'call', name: 'delegate_capability', args,
  }] }), requestMetadata);
}

test('delegation records round-trip the current result and native call identity', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  assert.ok(message.id);
  assert.notEqual(message.id, message.tool_call_id);
  assert.deepEqual(JSON.parse(message.text), { ...result, message_id: message.id });
  assert.deepEqual(message.artifact, { kind: 'executed', execution, result });
  assert.deepEqual(readCapabilityExecutionRecord(message), message.artifact);
  const request = invocation({ item: execution.workItemId, briefing: execution.briefing });
  const otherCall = createCapabilityExecutionMessage({ callId: 'other-call', execution, result, metadata });
  assert.deepEqual(readCapabilityExecutions([request, otherCall]), []);
  const [settled] = readCapabilityExecutions([request, message]);
  assert.equal(settled.call.id, 'call');
  assert.equal(settled.messageId, message.id);
  assert.deepEqual(settled.call.args, { item: execution.workItemId, briefing: execution.briefing });
  assert.ok(AIMessage.isInstance(request));
  assert.deepEqual(request.tool_calls?.[0]?.args, { item: execution.workItemId, briefing: execution.briefing });
  assert.deepEqual(settled.execution, execution);
  assert.equal(settled.result.delivery?.text, 'Report prepared.');
});

test('rebuilding a delegation receipt preserves its address and readers use the actual message ID', () => {
  const params = { callId: 'call', execution, result, metadata };
  const message = createCapabilityExecutionMessage(params);
  assert.equal(createCapabilityExecutionMessage(params).id, message.id);
  message.content = JSON.stringify({ ...result, message_id: 'untrusted' });
  assert.equal(readCapabilityExecutions([invocation(), message])[0].messageId, message.id);
  message.id = undefined;
  assert.throws(() => readCapabilityExecutions([invocation(), message]), /missing execution message ID/);
});

test('a delivery with unknown scope identifiers is not a valid execution record', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  message.artifact = { ...message.artifact,
    result: { ...result, delivery: { ...result.delivery, scope: { ...result.delivery.scope, other: 'unexpected' } } },
  };
  assert.throws(() => readCapabilityExecutionPairs([invocation(), message]), /artifact is not an execution record/);
});

test('the same provider call ID in two runs never crosses execution receipts', () => {
  const first = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  const nextMetadata = { ...metadata, runId: 'next-run', delegationId: 'next-delegation' };
  const next = createCapabilityExecutionMessage({ callId: 'call',
    execution: { ...execution, delegationId: nextMetadata.delegationId },
    result: { ...result, delivery: { ...result.delivery, text: 'New result',
      scope: { lane: 'capability:general', ...nextMetadata } } }, metadata: nextMetadata });
  const messages = [invocation(), first, invocation(undefined, { ...nextMetadata, source: 'supervisor' }), next];
  assert.notEqual(first.id, next.id);
  assert.deepEqual(readCapabilityExecutions(messages).map(({ result }) => result.delivery?.text),
    ['Report prepared.', 'New result']);
});

test('same-run retries settle only the immediately preceding delegation, including rejection', () => {
  const first = invocation();
  const retry = invocation();
  const done = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  const refused = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Unavailable.', metadata: { runId: metadata.runId } });
  for (const [a, b] of [[done, refused], [refused, done]]) {
    const pending = readCapabilityExecutionPairs([first, a, retry]);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].callMessage, first);
    const pairs = readCapabilityExecutionPairs([first, a, retry, b]);
    assert.deepEqual(pairs.map(pair => pair.resultMessage), [a, b]);
  }
  const afterOrphan = readCapabilityExecutionPairs([first, retry, done]);
  assert.equal(afterOrphan.length, 1);
  assert.equal(afterOrphan[0].callMessage, retry);
  assert.deepEqual(readCapabilityExecutionPairs([done, first]), []);
  assert.deepEqual(readCapabilityExecutionPairs([first, new HumanMessage('Next'), done]), []);
  const privateResult = setAgentMessageMetadata(refused, { lane: 'supervisor' });
  assert.deepEqual(readCapabilityExecutionPairs([first, privateResult, done]), []);
});

test('executed work can have an empty internal briefing even when the native call omits briefing', () => {
  const message = createCapabilityExecutionMessage({ callId: 'call', execution: { ...execution, briefing: '' }, result, metadata });
  const [settled] = readCapabilityExecutions([invocation({ item: execution.workItemId }), message]);
  assert.deepEqual(settled.call.args, { item: execution.workItemId });
  assert.equal(settled.execution.briefing, '');
});

test('settled work validates request and delivery scope', () => {
  const wrongScope = createCapabilityExecutionMessage({ callId: 'call', execution,
    result: { ...result, delivery: { ...result.delivery, scope: { ...result.delivery.scope, delegationId: 'another-delegation' } } },
    metadata });
  assert.throws(() => readCapabilityExecutions([invocation(), wrongScope]), /delivery scope does not match its delegation/);
  const wrongTask = createCapabilityExecutionMessage({ callId: 'call', execution, metadata,
    result: { ...result, delivery: { ...result.delivery, task: 'Different objective' } } });
  assert.throws(() => readCapabilityExecutions([invocation(), wrongTask]), /delivery scope does not match its delegation/);
  const otherRun = createCapabilityExecutionMessage({ callId: 'call', execution, result,
    metadata: { ...metadata, runId: 'another-run' } });
  assert.deepEqual(readCapabilityExecutions([invocation(), otherRun]), []);
});

test('Plan evidence requires the current request and receipt shapes', () => {
  const { workItemId, ...facts } = execution;
  const legacyExecution = { ...facts, planItemId: workItemId };
  const oldReceipt = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: JSON.stringify(result), status: 'success', artifact: { kind: 'executed', execution: legacyExecution, result } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation({ item: execution.workItemId, briefing: execution.briefing }), oldReceipt]), /artifact is not an execution record/);
  const oldRejection = setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
    content: 'Capability unavailable.', status: 'error', artifact: { kind: 'rejected' } }), metadata);
  assert.throws(() => readCapabilityExecutions([invocation(), oldRejection]), /artifact is not an execution record/);
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  assert.throws(() => readCapabilityExecutions([invocation({ item: execution.workItemId, briefing: execution.briefing }, metadata), receipt]), /request was not sent by Supervisor/);
  for (const args of [{ item: execution.workItemId, briefing: ' ' }, { briefing: execution.briefing },
    { item: 'wrong-item', briefing: execution.briefing }, legacyWorkArgs]) {
    assert.throws(() => readCapabilityExecutions([invocation(args), receipt]), /Corrupted delegate_capability record/);
  }
});

test('unsupported delegation shapes are distinct from inconsistent or missing evidence', () => {
  const receipt = createCapabilityExecutionMessage({ callId: 'call', execution, result, metadata });
  const read = (args?: Record<string, unknown>) => readCapabilityExecutionPairs([invocation(args), receipt]);
  assert.throws(() => read({ briefing: execution.briefing }), IncompatibleExecutionRecordError);
  const ordinaryError = (error: unknown) => error instanceof Error && !(error instanceof IncompatibleExecutionRecordError);
  assert.throws(() => read({ item: 'other' }), ordinaryError);
  receipt.artifact = { ...receipt.artifact, execution: { ...execution, independent: true } };
  assert.throws(() => read(), IncompatibleExecutionRecordError);
  receipt.artifact = undefined;
  assert.throws(() => read(), ordinaryError);
});

test('rejected work settles its item without becoming execution evidence', () => {
  const message = createRejectedCapabilityExecutionMessage({ callId: 'call', workItemId: execution.workItemId,
    content: 'Capability unavailable.', metadata });
  const messages = [invocation(), message];
  const [pair] = readCapabilityExecutionPairs(messages);
  assert.deepEqual(message.artifact, { kind: 'rejected', workItemId: execution.workItemId });
  assert.deepEqual(pair.record, message.artifact);
  assert.deepEqual(readCapabilityExecutions(messages), []);
  assert.throws(() => readCapabilityExecutionPairs([invocation({ item: 'wrong-item' }), message]),
    /Corrupted delegate_capability record/);
});

test('execution records reject malformed fields and unknown result properties', () => {
  for (const invalid of [{ ...result, status: 'unknown' },
    { ...result, status: 'stopped', stopReason: 'subagent_iteration_limit_reached' },
    { ...result, stopReason: 'subagent_context_limit_reached' },
    { status: 'stopped', delivery: null, stopReason: 'invalid' },
    { ...result, delivery: { ...result.delivery, id: 'obsolete' } },
    { ...result, delivery: { ...result.delivery, text: ' ' } },
    { ...result, unexpected: true }]) {
    const message = new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call', status: 'success',
      content: 'Invalid.', artifact: { kind: 'executed', execution, result: invalid } });
    assert.throws(() => readCapabilityExecutionRecord(message), /Corrupted delegate_capability record/);
  }
});

test('a receipt without final text distinguishes a natural return from a guard stop', () => {
  for (const outcome of [
    { status: 'returned', delivery: null },
    { status: 'stopped', delivery: null, stopReason: 'subagent_iteration_limit_reached' },
    { status: 'stopped', delivery: null, stopReason: 'subagent_context_limit_reached' },
  ] as const) {
    const message = createCapabilityExecutionMessage({ callId: 'call', execution, result: outcome, metadata });
    assert.equal(message.status, outcome.status === 'returned' ? 'success' : 'error');
    assert.ok(message.id);
    assert.deepEqual(JSON.parse(message.text), { ...outcome, message_id: message.id });
    const [settled] = readCapabilityExecutions([invocation(), message]);
    assert.deepEqual(settled.result, outcome);
  }
});
