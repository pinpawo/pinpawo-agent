import assert from 'node:assert/strict';
import test from 'node:test';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { defineInstructionDocument } from '../../types/capability';
import type { OrchestratorGraph } from '../createAgentRuntime';
import { collectWorkerEvidence, createEvidenceReader, evidenceMessages, type DeliveryReference } from '../messages/evidence';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../messages';
import { runAgent } from '../runAgent';
import { compactOrchestratorMessages, isContextCompactionMessage } from './contextCompaction';
import { createCapabilityExecutionMessage, readCapabilityExecutions, readDelegationDeliveries } from './executionMessages';
import { selectCapabilityMessages, selectEntryAnswerMessages } from './messageViews';
import { supervisorHistory } from './messageViews/supervisorEvidence';
import { buildRunSupervisorContextInput } from './prompts/runSupervisorAgent';
import { compileAgentRegistry } from './registry';
import { createCapabilityCatalog } from './runSupervisor/capabilityCatalog';
import { createCapabilityDisclosureState } from './runSupervisor/capabilityDisclosure';
import { createCapabilityRoutingManifest } from './runSupervisor/routingManifest';

const registry = compileAgentRegistry({ toolkits: [], capabilities: ['north', 'east'].map(name => ({
  name, description: name, uses: [], instructions: defineInstructionDocument({ content: 'Issue once.' }),
})) });
const config = { configurable: { thread_id: 'demo', registry } };
const threadId = config.configurable.thread_id;
const east = { id: 'item-1', capability: 'east', objective: 'Finish shipment after approval', status: 'pending' as const };
const removed = { id: 'retired', capability: 'north', objective: 'Withdrawn work', status: 'superseded' as const };
const workItems = [east, removed];
const uri = 'artifact://demo/shipment.pdf';

function history(n = 1, text = 'North issued.') {
  const scope = { runId: 'first', delegationId: 'delegation-' + n, lane: 'capability:north' as const };
  const task = 'Issue north ' + n;
  const execution = { capability: 'north', workItemId: 'north-' + n, task, delegationId: scope.delegationId, briefing: '' };
  const callId = 'call-' + n;
  const result = { status: 'returned' as const, delivery: { scope, task, text },
    deliverables: [{ uri, title: 'Shipment' }] };
  const metadata = { runId: scope.runId, source: 'supervisor' };
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { id: callId, name: 'delegate_capability', args: { item: execution.workItemId } },
  ] }), metadata);
  const receipt = createCapabilityExecutionMessage({ callId, execution, result, metadata, messageId: 'receipt-' + n });
  const published = evidenceMessages(execution, threadId, {
    ...result, evidence: collectWorkerEvidence([
      new AIMessage({ id: 'note-' + n, content: 'Private progress', tool_calls: [{ id: 'check', name: 'read', args: {} }] }),
      new ToolMessage({ id: 'tool-' + n, tool_call_id: 'check', name: 'read', content: 'Private result', status: 'success' }),
    ].map(message => setAgentMessageMetadata(message, scope)), scope),
  });
  return [call, receipt, ...published];
}

function output(...references: unknown[]) {
  return JSON.stringify({ summary: 'Wait for approval and combine both receipts.', references });
}
const north = { source: 'D1', work_item_id: east.id, purpose: 'Previous shipment receipt' };
const file = { source: 'A1', purpose: 'Original PDF' };

async function compact(messages: BaseMessage[], responses: string[], runnableConfig = config) {
  const inputs: string[] = [];
  const model = { invoke: async (input: BaseMessage[]) => {
    inputs.push(input[1].text);
    const next = responses.shift();
    assert.ok(next);
    return new AIMessage(next);
  } } as unknown as BaseChatModel;
  const result = await compactOrchestratorMessages({
    messages: [...messages, new HumanMessage('next')], model, workItems, runnableConfig,
    options: { keepMessages: 1, currentRunId: 'new' },
  });
  const kept = result.messages.slice(1);
  const summary = kept.filter(isContextCompactionMessage);
  assert.equal(summary.length, 1);
  const refs = (getAgentMessageMetadata(summary[0]).deliveryReferences ?? []) as DeliveryReference[];
  return { refs, inputs, kept, summary: summary[0] };
}

test('retired sources can support a different pending item, then be reselected independently or retired', async () => {
  const original = history();
  const first = await compact(original, [output(north, file, north,
    { ...file, source: 'A42' }, { ...file, uri: 'artifact://other' }, { ...north, source: 'D99' })]);
  assert.ok(first.inputs[0].includes(east.objective));
  for (const hidden of [removed.objective, 'Private progress', 'Private result']) {
    assert.ok(!first.inputs[0].includes(hidden));
  }
  assert.deepEqual(first.refs, [
    { message_id: 'receipt-1', purpose: north.purpose, work_item_id: east.id },
    { message_id: 'receipt-1', purpose: file.purpose, uri },
  ]);
  assert.equal(first.refs[0].message_id, original[1].id);
  assert.equal(readCapabilityExecutions(first.kept)[0].messageId, original[1].id);
  assert.ok(!first.summary.text.includes(uri));
  assert.deepEqual(readDelegationDeliveries(first.kept), readDelegationDeliveries(original));
  const second = await compact(first.kept, [output(file)]);
  assert.ok(second.inputs[0].includes(north.purpose));
  assert.ok(!second.inputs[0].includes('North issued.'));
  assert.deepEqual(second.refs, [first.refs[1]]);
  const third = await compact(second.kept, [output()]);
  assert.deepEqual(third.refs, []);
  assert.ok(!third.inputs[0].includes(north.purpose));
  assert.ok(third.kept.includes(original[2]));
  assert.deepEqual(readDelegationDeliveries(third.kept), readDelegationDeliveries(original));
  assert.equal(east.status, 'pending');
});

function project(messages: BaseMessage[], allowedCapabilityNames?: string[], directReadRunIds = new Set(['new'])) {
  const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames });
  return buildRunSupervisorContextInput({
    catalog, messages, inputId: 'input', runId: 'new', mode: 'entry',
    workQueue: { idPrefix: 'item', items: [east] }, capabilityDisclosure: createCapabilityDisclosureState({ catalog }),
  }, [], createCapabilityRoutingManifest({ catalog }), supervisorHistory(readCapabilityExecutions(messages), directReadRunIds));
}

test('main references survive catalog changes and disappear when the original receipt is absent', async () => {
  const { kept, summary } = await compact(history(), [output(north, file)]);
  const entry = selectEntryAnswerMessages({ messages: kept, runId: 'new' }).messages;
  assert.ok(!JSON.stringify(entry).includes(uri));
  assert.ok(project(kept).includes(uri));
  const direct = project(kept, undefined, new Set(['new', 'first']));
  assert.ok(!direct.includes(uri) && !direct.includes('receipt-1'));
  assert.ok(project(kept, ['east']).includes(uri));
  assert.ok(!project([summary]).includes(uri));
  const next = await compact(kept, [output(north)], { configurable: { registry, thread_id: 'new-thread' } });
  assert.ok(next.inputs[0].includes(north.purpose));
  assert.equal(next.refs[0].message_id, 'receipt-1');
});

test('restored summary references stay out of serialized model, Toolkit and SDK messages', async () => {
  const { summary } = await compact(history(), [output(north, file)]);
  summary._updateId('saved-summary');
  const { serde } = new MemorySaver();
  const [type, data] = await serde.dumpsTyped(summary);
  const restored = await serde.loadsTyped(type, data);
  assert.ok(AIMessage.isInstance(restored));
  const messages = [restored];
  const entry = selectEntryAnswerMessages({ messages, runId: 'next' });
  const worker = selectCapabilityMessages({ history: messages,
    delegation: { runId: 'next', id: 'delegate', task: east.objective, briefing: '' } });
  const graph = { invoke: async () => ({ messages }) } as unknown as OrchestratorGraph;
  const sdk = await runAgent(graph, { threadId: 'demo', messages: [], allowedCapabilityNames: [] }, { registry });
  for (const view of [entry.messages, worker.messages, worker.canonicalMessages, sdk.messages]) {
    assert.equal(view[0].id, summary.id);
    assert.equal(view[0].text, summary.text);
    assert.ok(isContextCompactionMessage(view[0]));
    assert.equal(getAgentMessageMetadata(view[0]).deliveryReferences, undefined);
    assert.ok(!JSON.stringify(view).includes(uri) && !JSON.stringify(view).includes(north.purpose));
  }
  assert.ok(JSON.stringify(restored).includes(uri));
});

test('delivery previews stay bounded while the model can keep all useful references across summaries', async () => {
  const text = '😀'.repeat(900) + 'ORIGINAL-CODE' + '𐐀'.repeat(900);
  const rows = Array.from({ length: 31 }, (_, i) => history(i + 1, text)).flat();
  const links = Array.from({ length: 31 }, (_, i) => ({
    ...north, source: 'D' + (i + 1), purpose: north.purpose.repeat(4) + (i + 1),
  }));
  const longPurpose = 'Verify every shipment against its signed receipt. '.repeat(5) + 'Last shipment';
  links[30].purpose = longPurpose;
  const result = await compact(rows, [output({ ...north, work_item_id: removed.id }, ...links)]);
  const [input] = result.inputs;
  assert.ok(!input.includes('ORIGINAL-CODE'));
  assert.ok(input.includes('😀') && input.includes('𐐀'));
  assert.ok(input.length < text.length * 10);
  assert.deepEqual(result.refs, links.map(({ purpose }, i) => ({
    message_id: 'receipt-' + (i + 1), work_item_id: east.id, purpose,
  })));
  assert.ok(JSON.stringify(result.refs).length > 4096);
  assert.ok(project(result.kept).includes(longPurpose));
  const next = await compact(result.kept, [output(links[30])]);
  assert.ok(next.inputs[0].includes(longPurpose));
  assert.deepEqual(next.refs, [result.refs[30]]);
  const view = createEvidenceReader({
    messages: result.kept, runId: 'new', threadId, capabilityNames: ['north'],
    executions: readCapabilityExecutions(result.kept),
  })!;
  const [record] = view.query({ message_id: result.refs[0].message_id, detail: 'full' }).records;
  assert.ok(record.kind === 'delivery');
  assert.equal(record.delivery.text, text);
});

test('an invalid or empty summary gets one repair request and cannot overwrite history on repeated failure', async () => {
  const original = history();
  const copy = JSON.stringify(original);
  for (const invalid of ['{"summary":', ' ']) {
    const repaired = await compact(original, [invalid, output(north)]);
    assert.equal(repaired.inputs.length, 2);
    assert.equal(repaired.refs[0].message_id, 'receipt-1');
  }
  await assert.rejects(compact(original, ['{}', '{"summary":']), /invalid summary/);
  assert.equal(JSON.stringify(original), copy);
});
