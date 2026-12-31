import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { createDeliveryResult, withDeliveryCalls } from '../../../testing/capabilityDelivery';
import { EVIDENCE_LANE, getAgentMessageLane } from '../../messages';
import { defineInstructionDocument } from '../../../types/capability';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../controlPrimitives';
import { compileAgentRegistry } from '../registry';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { createRunSupervisorAgent, RUN_SUPERVISOR_RECURSION_LIMIT, RUN_SUPERVISOR_STEP_LIMIT_NOTICE } from './agent';
import { createCapabilityCatalog } from './capabilityCatalog';
import { planWorkForFixture, visibleItems } from './testing';

type Turn = AIMessage | ((messages: BaseMessage[]) => AIMessage);
class Script extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly turns: Turn[]) { super({}); }
  _llmType() { return 'supervisor-checkpoint'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const turn = this.turns.shift();
    assert.ok(turn, 'unexpected model call');
    const message = typeof turn === 'function' ? turn(messages) : turn;
    return { generations: [{ message, text: message.text }] };
  }
}

const task = { capability: 'general', objective: 'Inspect the repository.' };
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect and report.' }),
}] });
const options = { configurable: { thread_id: 'restart', registry }, durability: 'sync' as const };
const call = (name: string, args: Record<string, unknown>, id: string) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
const input = () => buildOrchestratorRunInput([new HumanMessage(task.objective)]);

function success(messages: BaseMessage[], callId: string) {
  const receipt = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === callId);
  assert.ok(ToolMessage.isInstance(receipt));
  assert.equal(receipt.status, 'success');
  return receipt;
}

function fixture(checkpoint: MemorySaver, workerTurns: Turn[] = [new AIMessage('Inspected.')]) {
  const answer = new Script([call('plan_request', { goal: task.objective }, 'entry')]);
  const subagent = new Script(workerTurns);
  const open = (act: Script) => createOrchestratorGraph({ checkpoint, models: { answer, act, subagent } });
  return { open, subagent };
}

function stopAfterMessage(stop: AbortController, messageId: string) {
  return new class extends MemorySaver {
    override async put(...args: Parameters<MemorySaver['put']>) {
      const saved = await super.put(...args);
      const messages = args[1].channel_values.messages as BaseMessage[] | undefined;
      if (messages?.at(-1)?.id === messageId) stop.abort();
      return saved;
    }
  }();
}

for (const afterDelivery of [false, true]) {
  test(`restart preserves the plan and receipts ${afterDelivery ? 'after a history query' : 'before delegation'}`, async () => {
    const { open, subagent } = fixture(new MemorySaver());
    const stop = new AbortController();
    const turns: Turn[] = [call('update_plan', { add: [task] }, 'add')];
    if (afterDelivery) turns.push(
      messages => call('delegate_capability', planWorkForFixture(messages, task), 'inspect'),
      call('query_agent_messages', { kind: 'delivery' }, 'query'),
      messages => call('update_plan', { complete: [visibleItems(messages)[0].id] }, 'complete'),
    );
    const first = new Script([...turns, () => { stop.abort(); throw stop.signal.reason; }]);
    const prior = createDeliveryResult({ id: 'older', sourceLane: 'capability:general', runId: 'earlier',
      delegationId: 'previous', result: 'Earlier inspection.', task: 'Earlier', createdAt: '2026-01-01T00:00:00Z' });
    const start = afterDelivery
      ? buildOrchestratorRunInput([...withDeliveryCalls([prior]), new HumanMessage(task.objective)]) : input();
    await assert.rejects(open(first).invoke(start, { ...options, signal: stop.signal }), () => stop.signal.aborted);
    const before = first.inputs.at(-1)!;
    const receipts = before.filter(ToolMessage.isInstance);
    const edit = success(before, afterDelivery ? 'complete' : 'add');
    assert.ok(edit.id);
    assert.equal(edit.name, 'update_plan');
    const expected = visibleItems([edit]);
    assert.equal(expected[0].status, afterDelivery ? 'completed' : 'pending');
    assert.deepEqual(visibleItems(before), expected);
    if (afterDelivery) {
      const { records } = JSON.parse(success(before, 'query').text);
      assert.deepEqual(records.map((row: { message_id: string }) => row.message_id), [prior.id]);
      assert.ok(before.some(m => getAgentMessageLane(m) === EVIDENCE_LANE && m.text === 'Inspected.'));
    }

    const resumed = new Script([call('list_work', {}, 'list'), new AIMessage('Done.')]);
    const graph = open(resumed);
    // Root still owns the last handoff, even with the same field name and checkpointer.
    const { values: root } = await graph.getState(options);
    assert.equal(root.workQueueRunId, afterDelivery ? root.runId : null);
    if (afterDelivery) assert.deepEqual(root.workQueue.items, [{ ...expected[0], status: 'pending' }]);
    else assert.equal(root.workQueue, null);
    const result = await graph.invoke(null, options);
    assert.deepEqual(visibleItems(resumed.inputs[0]), expected);
    const identity = (m: ToolMessage) => [m.id, m.tool_call_id, m.text];
    assert.deepEqual(resumed.inputs[0].filter(ToolMessage.isInstance).map(identity), receipts.map(identity));
    assert.deepEqual(visibleItems([success(resumed.inputs[1], 'list')]), expected);
    assert.equal(result.workQueueRunId, result.runId);
    assert.deepEqual(result.workQueue?.items, expected);
    assert.equal(subagent.inputs.length, afterDelivery ? 1 : 0);
  });
}

test('a resumed Supervisor keeps the native batch and report across an edit to the objective', async () => {
  const inspect = tool(() => 'One file changed.', {
    name: 'inspect', description: 'Inspect files.', schema: z.object({}),
  });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'files', description: 'Files', tools: [{ tool: inspect }] }],
    capabilities: [{ name: 'general', description: 'Inspect', uses: ['files'],
      instructions: defineInstructionDocument({ content: 'Inspect and report.' }) }],
  });
  const config = { ...options, configurable: { ...options.configurable, registry } };
  const { open, subagent } = fixture(new MemorySaver(), [
    new AIMessage({ content: 'Checking files.', tool_calls: [{ name: 'inspect', args: {}, id: 'files' }] }),
    new AIMessage('Inspected.'),
  ]);
  const stop = new AbortController();
  const first = new Script([
    call('update_plan', { add: [task] }, 'add'),
    messages => call('delegate_capability', planWorkForFixture(messages, task), 'dispatch'),
    messages => call('update_plan', { update: [{ id: visibleItems(messages)[0].id, objective: 'Review tests.' }] }, 'edit'),
    () => { stop.abort(); throw stop.signal.reason; },
  ]);
  await assert.rejects(open(first).invoke(input(), { ...config, signal: stop.signal }), () => stop.signal.aborted);
  const evidence = (messages: BaseMessage[]) => messages.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE);
  const before = evidence(first.inputs.at(-1)!);
  assert.deepEqual(before.map(m => m.text), ['Checking files.', 'One file changed.', 'Inspected.']);
  const resumed = new Script([new AIMessage('Done.')]);
  const result = await open(resumed).invoke(null, config);
  const identity = (m: BaseMessage) => [m.id, m.text, ToolMessage.isInstance(m) ? m.tool_call_id : undefined];
  assert.deepEqual(evidence(resumed.inputs[0]).map(identity), before.map(identity));
  assert.deepEqual(evidence(result.messages).map(identity), before.map(identity));
  assert.equal(result.workQueue?.items[0].objective, 'Review tests.');
  assert.equal(subagent.inputs.length, 2);
});

for (const resumeAt of ['model', 'tools']) {
  test(`parallel document reads share the remaining budget when resuming at ${resumeAt}`, async () => {
    const registry = compileAgentRegistry({ toolkits: [], capabilities: ['general', 'editor', 'writer', 'reader'].map(name => ({
      name, description: name, uses: [], instructions: defineInstructionDocument({ content: name }),
    })) });
    const config = { ...options, configurable: { ...options.configurable, registry } };
    // Root has general, the interrupted decision has editor. Either new document fits, both do not.
    const maxDocumentReadBytes = createCapabilityCatalog({ registry }).entries
      .filter(entry => entry.capabilityName !== 'reader')
      .reduce((sum, entry) => sum + Buffer.byteLength(entry.content), 0);
    const stop = new AbortController();
    const checkpoint = stopAfterMessage(stop, 'parallel-details');
    const answer = new Script([call('plan_request', { goal: task.objective }, 'entry')]);
    const subagent = new Script([new AIMessage('Inspected.')]);
    const open = (act: Script) => createOrchestratorGraph({ checkpoint, models: { answer, act, subagent },
      runSupervisorRunner: createRunSupervisorAgent({ model: act, maxDocumentReadBytes }) });
    const parallel = new AIMessage({ content: '', id: resumeAt === 'tools' ? 'parallel-details' : 'retry',
      tool_calls: ['writer', 'reader'].map(name => ({ name: 'capability_details', args: { names: [name] }, id: name })),
    });
    const first = new Script([
      call('capability_details', { names: ['general'] }, 'initial'),
      call('update_plan', { add: [task] }, 'add'),
      messages => call('delegate_capability', planWorkForFixture(messages, task), 'dispatch'),
      new AIMessage({ content: '', tool_calls: ['local-a', 'local-b'].map(id => ({
        name: 'capability_details', args: { names: ['editor'] }, id,
      })) }),
      resumeAt === 'tools' ? parallel : () => { stop.abort(); throw stop.signal.reason; },
    ]);
    await assert.rejects(open(first).invoke(input(), { ...config, signal: stop.signal }), () => stop.signal.aborted);
    const resumed = new Script([...(resumeAt === 'model' ? [parallel] : []), new AIMessage('Done.')]);
    const result = await open(resumed).invoke(null, config);
    const receipts = resumed.inputs.at(-1)!.filter(ToolMessage.isInstance);
    // Same-step calls see the same graph state. Only one should have returned the body.
    const local = receipts.filter(m => m.tool_call_id.startsWith('local-')).map(m => JSON.parse(m.text));
    assert.equal(local.length, 2);
    assert.deepEqual(local.flatMap(m => m.documents.map((d: { capabilityName: string }) => d.capabilityName)), ['editor']);
    assert.deepEqual(local.flatMap(m => m.alreadyDisclosed), ['editor']);
    const reads = receipts.filter(m => m.tool_call_id === 'writer' || m.tool_call_id === 'reader');
    assert.equal(reads.length, 2);
    const accepted = reads.find(m => m.status !== 'error');
    const refused = reads.find(m => m.status === 'error');
    assert.ok(accepted && refused);
    assert.equal(JSON.parse(accepted.text).documents[0].capabilityName, accepted.tool_call_id);
    assert.deepEqual(JSON.parse(refused.text).notDisclosed, [refused.tool_call_id]);
    assert.deepEqual(result.runCapabilityDisclosure?.disclosedCapabilityNames, ['general', 'editor', accepted.tool_call_id]);
    assert.equal(subagent.inputs.length, 1);
  });
}

test('restart after the model batch is saved still rejects every mixed call before any edit', async () => {
  const stop = new AbortController();
  const { open } = fixture(stopAfterMessage(stop, 'mixed'));
  const first = new Script([new AIMessage({ id: 'mixed', content: '', tool_calls: [
    { name: 'update_plan', args: { add: [task] }, id: 'add' },
    { name: 'list_work', args: {}, id: 'list' },
  ] })]);
  await assert.rejects(open(first).invoke(input(), { ...options, signal: stop.signal }), () => stop.signal.aborted);
  const resumed = new Script([call('list_work', {}, 'retry'), new AIMessage('Stopped.')]);
  const result = await open(resumed).invoke(null, options);
  const receipts = resumed.inputs[0].filter(ToolMessage.isInstance);
  assert.deepEqual(receipts.map(m => [m.tool_call_id, m.status]).sort(), [['add', 'error'], ['list', 'error']]);
  assert.deepEqual(visibleItems(resumed.inputs[0]), []);
  assert.deepEqual(visibleItems([success(resumed.inputs[1], 'retry')]), []);
  assert.deepEqual(result.workQueue?.items, []);
});

test('parallel calls share one budget check per batch and one more on restart', async () => {
  const stop = new AbortController();
  const checkpoint = stopAfterMessage(stop, 'interrupted');
  const answer = new Script([call('plan_request', { goal: task.objective }, 'entry')]);
  const subagent = new Script([]);
  let checks = 0;
  const open = (act: Script) => createOrchestratorGraph({
    checkpoint, models: { answer, act, subagent },
    runSupervisorRunner: {
      invoke: (params, config) => createRunSupervisorAgent({ model: act }).invoke({
        ...params, get remainingDelegations() { checks++; return 1; },
      }, config),
    },
  });
  const batch = (id: string) => (messages: BaseMessage[]) => new AIMessage({
    id, content: '', tool_calls: visibleItems(messages).map((item, index) => ({
      name: 'delegate_capability', args: { item: item.id }, id: `${id}-${index}`,
    })),
  });
  const add = ['A', 'B', 'C'].map(objective => ({ ...task, objective }));
  const first = new Script([call('update_plan', { add }, 'add'), batch('first'), batch('interrupted')]);
  await assert.rejects(open(first).invoke(input(), { ...options, signal: stop.signal }), () => stop.signal.aborted);
  assert.equal(checks, 2);

  const resumed = new Script([call('list_work', {}, 'retry'), new AIMessage('Done.')]);
  await open(resumed).invoke(null, options);
  assert.equal(checks, 3);
  const errors = resumed.inputs[0].filter(ToolMessage.isInstance).filter(m => m.status === 'error');
  assert.deepEqual(errors.map(m => m.tool_call_id).sort(),
    ['first-0', 'first-1', 'first-2', 'interrupted-0', 'interrupted-1', 'interrupted-2']);
  assert.deepEqual(visibleItems([success(resumed.inputs[1], 'retry')]), visibleItems(first.inputs[1]));
  assert.equal(subagent.inputs.length, 0);
});

test('the Supervisor step limit retains the final tool edit even without another model call', async () => {
  const { open, subagent } = fixture(new MemorySaver());
  const edits = Array.from({ length: RUN_SUPERVISOR_RECURSION_LIMIT }, (_, i) =>
    call('update_plan', { add: [{ ...task, objective: `Item ${i}` }] }, `add-${i}`));
  const act = new Script(edits);
  const result = await open(act).invoke(input(), { ...options, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT });
  assert.equal(result.messages.at(-1)?.text, RUN_SUPERVISOR_STEP_LIMIT_NOTICE);
  // Alternating model and tool steps end on a tool. The last prompt is one edit behind.
  const lastView = visibleItems(act.inputs.at(-1)!);
  assert.ok(result.workQueue);
  const { items } = result.workQueue;
  assert.deepEqual(items.slice(0, -1), lastView);
  assert.equal(items.length, act.inputs.length);
  assert.equal(items.at(-1)?.objective, `Item ${act.inputs.length - 1}`);
  const reloaded = await open(new Script([])).getState(options);
  assert.deepEqual(reloaded.values.workQueue, result.workQueue);
  assert.equal(reloaded.values.workQueueRunId, result.workQueueRunId);
  assert.equal(subagent.inputs.length, 0);
});

test('exhaustion after restart preserves the edits on both sides of the checkpoint', async () => {
  const { open } = fixture(new MemorySaver());
  const config = { ...options, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  const stop = new AbortController();
  const split = Math.floor(RUN_SUPERVISOR_RECURSION_LIMIT / 2) - 1;
  const edit = (i: number) => call('update_plan', { add: [{ ...task, objective: `Item ${i}` }] }, `add-${i}`);
  const first = new Script([
    ...Array.from({ length: split }, (_, i) => edit(i)),
    () => { stop.abort(); throw stop.signal.reason; },
  ]);
  await assert.rejects(open(first).invoke(input(), { ...config, signal: stop.signal }), () => stop.signal.aborted);
  const resumed = new Script(Array.from({ length: RUN_SUPERVISOR_RECURSION_LIMIT }, (_, i) => edit(i + split)));
  const result = await open(resumed).invoke(null, config);
  assert.equal(result.messages.at(-1)?.text, RUN_SUPERVISOR_STEP_LIMIT_NOTICE);
  const before = visibleItems(first.inputs.at(-1)!);
  assert.equal(before.length, split);
  assert.deepEqual(visibleItems(resumed.inputs[0]), before);
  assert.ok(result.workQueue);
  const { items } = result.workQueue;
  assert.deepEqual(items.slice(0, split), before);
  assert.deepEqual(items.slice(split).map(item => item.objective),
    resumed.inputs.map((_, i) => `Item ${i + split}`));
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
});

test('a lower caller recursion limit still propagates to the caller', async () => {
  const { open } = fixture(new MemorySaver());
  const act = new Script(Array.from({ length: 12 }, (_, i) => call('list_work', {}, `list-${i}`)));
  await assert.rejects(open(act).invoke(input(), { ...options, recursionLimit: 11 }), { name: 'GraphRecursionError' });
  assert.ok(act.inputs.length > 0);
});
