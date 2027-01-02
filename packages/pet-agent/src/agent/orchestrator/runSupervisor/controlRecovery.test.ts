import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { isDelegationBriefingMessage } from '../delegation';
import { createOrchestratorGraph } from '../runtime/graph';
import { createAgentTestSession } from '../../../testing/agentTestSession';
import { buildOrchestratorRunInput } from '../state';
import { initialWorkQueue } from './state';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';
import { createRunSupervisorProbe, planWorkForFixture, visibleItems } from './testing';
import { createCapabilityCatalog } from './capabilityCatalog';
import { createCapabilityDisclosureState } from './capabilityDisclosure';
import { getAgentMessageMetadata, queryAgentMessages } from '../../messages';
import { readCapabilityExecutions } from '../executionMessages';

class RecoveryModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: (AIMessage | ((messages: BaseMessage[]) => AIMessage))[]) { super({}); }
  _llmType() { return 'control-recovery'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    const response = this.responses.shift();
    const message = typeof response === 'function' ? response(messages) : response;
    if (!message) throw new Error('Unexpected model invocation');
    return { generations: [{ message, text: message.text }] };
  }
}
function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
const task = { capability: 'general', objective: 'Inspect the repository.' };
function delegate(id: string, item = task, briefing = 'Execute the current objective.') {
  return (messages: BaseMessage[]) => call('delegate_capability', planWorkForFixture(messages, item, briefing), id);
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
}] });

const createPair = () => call('update_plan', { add: [task, { ...task, objective: 'Inspect tests.' }] }, 'create');
function pair(messages: BaseMessage[]) {
  const tool_calls = visibleItems(messages).map(({ id }, index) => ({
    name: 'delegate_capability', args: { item: id, briefing: `Check ${index}` }, id: `call-${index}`, type: 'tool_call' as const,
  }));
  return new AIMessage({ content: '', tool_calls, additional_kwargs: { reasoning_content: 'Inspect separately.' } });
}
function probe(model: RecoveryModel, remainingDelegations = 2) {
  const catalog = createCapabilityCatalog({ registry });
  return createRunSupervisorProbe({ model }).invoke({ catalog, remainingDelegations,
    mode: 'entry', inputId: 'test', runId: 'run',
    messages: [], workQueue: initialWorkQueue('run'),
    capabilityDisclosure: createCapabilityDisclosureState({ catalog }) });
}

test('parallel handoff publishes one native request and its unchanged queue snapshot', async () => {
  const model = new RecoveryModel([
    new AIMessage({ content: '', tool_calls: [
      { name: 'capability_details', args: { names: ['general'] }, id: 'details' },
      { name: 'list_work', args: {}, id: 'list' },
    ] }),
    createPair(),
    pair,
  ]);
  const result = await probe(model);
  assert.equal(result.runPendingDelegation, null);
  assert.deepEqual(result.workQueue.items, visibleItems(model.inputs[2]));
  assert.deepEqual(result.capabilityDisclosure.disclosedCapabilityNames, ['general']);
  const main = queryAgentMessages(result.messages).main().select().messages;
  assert.equal(main.length, 1);
  const [request] = main;
  assert.ok(AIMessage.isInstance(request));
  assert.equal(getAgentMessageMetadata(request).source, 'supervisor');
  assert.deepEqual(request.tool_calls, pair(model.inputs[2]).tool_calls);
  assert.equal(request.additional_kwargs.reasoning_content, 'Inspect separately.');
});

test('a serial continuation of parallel work includes only the selected item’s Note and tool result', async () => {
  const inspected: string[] = [];
  const inspect = tool(({ target }) => {
    inspected.push(target);
    return `result-${target}`;
  }, {
    name: 'inspect', description: 'Look up evidence.', schema: z.object({ target: z.string() }),
  });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'checks', description: 'Checks.', tools: [{ tool: inspect }] }],
    capabilities: [{ name: 'general', description: 'Inspect.', uses: ['checks'],
      instructions: defineInstructionDocument({ content: 'Inspect and report.' }) }],
  });
  const checkpoint = new MemorySaver();
  const options = { configurable: { thread_id: 'parallel-continuation', registry } };
  const firstTurn = (messages: BaseMessage[]) => {
    const briefing = messages.find(isDelegationBriefingMessage)!;
    const target = briefing.text.includes('Check 0') ? 'A' : 'B';
    if (ToolMessage.isInstance(messages.at(-1))) return new AIMessage(`public-${target}`);
    const request = call('inspect', { target }, `inspect-${target}`);
    request.content = `note-${target}`;
    return request;
  };
  const first = await createOrchestratorGraph({ checkpoint, models: {
    answer: new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]),
    act: new RecoveryModel([createPair(), pair, new AIMessage('Checked both.')]),
    subagent: new RecoveryModel(Array(4).fill(firstTurn)),
  } }).invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.deepEqual(readCapabilityExecutions(first.messages).map(e => e.result.delivery?.text), ['public-A', 'public-B']);
  const worker = new RecoveryModel([new AIMessage('Rechecked A.')]);
  const resumed = await createOrchestratorGraph({ checkpoint, models: {
    answer: new RecoveryModel([call('continue', {}, 'continue')]),
    act: new RecoveryModel([delegate('retry'), new AIMessage('Done.')]),
    subagent: worker,
  } }).invoke(buildOrchestratorRunInput([new HumanMessage('Recheck the first task.')]), options);
  assert.ok(first.workQueue);
  assert.equal(readCapabilityExecutions(resumed.messages).at(-1)?.execution.workItemId, first.workQueue.items[0].id);
  const [input] = worker.inputs;
  assert.ok(input.some(message => message.text.includes('public-B')));
  assert.deepEqual(inspected.sort(), ['A', 'B']);
  const briefing = input.at(-1)!;
  assert.ok(isDelegationBriefingMessage(briefing));
  assert.deepEqual(input.filter(ToolMessage.isInstance), []);
  for (const value of ['note-A', 'inspect-A', 'result-A']) assert.ok(briefing.text.includes(value));
  for (const value of ['note-B', 'inspect-B', 'result-B']) assert.ok(!input.some(m => m.text.includes(value)));
  for (const value of ['result-A', 'result-B']) {
    assert.equal(resumed.messages.filter(m => m.text === value).length, 1);
  }
});

for (const problem of ['duplicate', 'unknown', 'invalid arguments', 'mixed read', 'over budget'] as const) {
  test(`parallel handoff rejects the entire batch for ${problem} and allows correction`, async () => {
    const model = new RecoveryModel([createPair(), messages => {
      const [first, second] = pair(messages).tool_calls!;
      if (problem === 'duplicate') second.args.item = first.args.item;
      if (problem === 'unknown') second.args.item = 'missing';
      if (problem === 'invalid arguments') second.args.briefing = 3;
      const other = problem === 'mixed read' ? { name: 'list_work', id: second.id, args: {} } : second;
      return new AIMessage({ content: '', tool_calls: [first, other] });
    }, problem === 'over budget' ? delegate('retry') : pair]);
    const result = await probe(model, problem === 'over budget' ? 1 : 2);
    const failures = model.inputs[2].filter(ToolMessage.isInstance).filter(message => message.status === 'error');
    assert.deepEqual(failures.map(message => message.tool_call_id).sort(), ['call-0', 'call-1']);
    assert.deepEqual(result.workQueue.items, visibleItems(model.inputs[1]));
    const main = queryAgentMessages(result.messages).main().select().messages;
    assert.equal(main.length, 1);
    const [request] = main;
    assert.ok(AIMessage.isInstance(request));
    assert.deepEqual(request.tool_calls?.map(call => call.id),
      problem === 'over budget' ? ['retry'] : ['call-0', 'call-1']);
  });
}

for (const change of ['complete', 'remove']) {
  test(`parallel handoff checks IDs against the queue after ${change}`, async () => {
    let original: AIMessage;
    const model = new RecoveryModel([
      createPair(),
      messages => {
        original = pair(messages);
        return call('update_plan', { [change]: [visibleItems(messages)[1].id] }, 'edit');
      },
      () => original,
      delegate('retry'),
    ]);
    const result = await probe(model);
    const failures = model.inputs[3].filter(ToolMessage.isInstance).filter(message => message.status === 'error');
    assert.deepEqual(failures.map(message => message.tool_call_id).sort(), ['call-0', 'call-1']);
    assert.equal(result.runPendingDelegation?.toolCallId, 'retry');
    assert.equal(result.workQueue.items[1].status, change === 'complete' ? 'completed' : 'superseded');
  });
}

test('malformed JSON is not recast as an executable tool call', async () => {
  const invalid = new AIMessage({ content: '',
    invalid_tool_calls: [{ name: 'update_plan', id: 'bad-plan', args: '{"unfinished":', error: 'Invalid JSON', type: 'invalid_tool_call' }] });
  const supervisor = new RecoveryModel([invalid]);
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const { checkpoint, threadId } = createAgentTestSession('malformed-json');
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: threadId, registry },
  }), /must reply or explicitly request execution/);
  assert.equal(executor.inputs.length, 0);
  assert.equal(supervisor.inputs.length, 1);
  assert.equal(invalid.tool_calls?.length, 0);
  assert.equal(invalid.invalid_tool_calls?.[0]?.args, '{"unfinished":');
});

test('a malformed sibling prevents a valid single delegation from slipping through', async () => {
  const model = new RecoveryModel([createPair(), messages => new AIMessage({
    content: '', tool_calls: pair(messages).tool_calls!.slice(0, 1),
    invalid_tool_calls: [{ name: 'delegate_capability', id: 'bad', args: '{"item":', error: 'Invalid JSON', type: 'invalid_tool_call' }],
  }), delegate('retry')]);
  const result = await probe(model);
  assert.equal(result.runPendingDelegation?.toolCallId, 'retry');
  const feedback = model.inputs[2].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'call-0');
  assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error');
});

async function run(responses: ConstructorParameters<typeof RecoveryModel>[0], executor = new RecoveryModel([])) {
  const supervisor = new RecoveryModel(responses);
  const entry = new RecoveryModel([new AIMessage({
    id: 'entry-row', content: '', tool_calls: [{ name: 'plan_request', args: { goal: task.objective }, id: 'entry' }],
  })]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver(),
  });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]),
    { configurable: { thread_id: 'recovery', registry } });
  return { supervisor, executor, output };
}

test('Supervisor runs a parallel read batch with one previously settled call ID and one fresh ID', async () => {
  const read = { name: 'list_work', id: 'read', args: {} };
  const details = { name: 'capability_details', id: 'details', args: { names: ['general'] } };
  const { supervisor, output } = await run([
    new AIMessage({ id: 'local-row', content: '', tool_calls: [read] }),
    new AIMessage({ id: 'local-row', content: '', tool_calls: [read, details] }),
    new AIMessage('Done.'),
  ]);
  const receipts = supervisor.inputs[2].filter(ToolMessage.isInstance);
  assert.deepEqual(receipts.map(m => m.tool_call_id), ['read', 'read', 'details']);
  assert.ok(receipts.every(m => m.status !== 'error'));
  assert.equal(new Set(receipts.map(m => m.id)).size, 3);
  assert.deepEqual(output.runCapabilityDisclosure?.disclosedCapabilityNames, ['general']);
});

for (const count of [1, 2]) {
  test(`Supervisor preserves a hidden Entry row when dispatching ${count} item(s) with its message ID`, async () => {
    const { output, supervisor, executor } = await run([
      createPair(),
      messages => new AIMessage({
        id: 'entry-row', content: '', tool_calls: pair(messages).tool_calls!.slice(0, count),
      }),
      new AIMessage({ id: 'entry-row', content: 'Done.' }),
    ], new RecoveryModel(Array.from({ length: count }, () => new AIMessage('Checked.'))));
    assert.ok(supervisor.inputs.every(turn => !turn.some(m => m.id === 'entry-row')));
    const entry = output.messages.find(m => m.id === 'entry-row');
    assert.ok(AIMessage.isInstance(entry) && entry.tool_calls?.[0]?.name === 'plan_request');
    assert.equal(executor.inputs.length, count);
    assert.deepEqual(readCapabilityExecutions(output.messages).map(e => e.call.id), ['call-0', 'call-1'].slice(0, count));
    assert.equal(output.messages.at(-1)?.text, 'Done.');
    assert.notEqual(output.messages.at(-1)?.id, entry.id);
  });
}

test('Supervisor dispatches both parallel calls when the provider returns an empty message ID', async () => {
  const { executor, output } = await run([
    createPair(),
    messages => new AIMessage({ id: '', content: '', tool_calls: pair(messages).tool_calls }),
    new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('First.'), new AIMessage('Second.')]));
  assert.equal(executor.inputs.length, 2);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(e => e.call.id), ['call-0', 'call-1']);
  assert.equal(output.messages.at(-1)?.text, 'Done.');
});

test('identical delegations sharing a call ID in one response hand off exactly once', async () => {
  const { output, executor } = await run([
    createPair(),
    messages => {
      const [first] = pair(messages).tool_calls!;
      return new AIMessage({ content: '', tool_calls: [first, { ...first, args: { ...first.args } }] });
    },
    new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('Verified.')]));
  assert.equal(executor.inputs.length, 1);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(({ call }) => call.id), ['call-0']);
});

test('one call ID for different items blocks the whole batch before any handoff', async () => {
  const executor = new RecoveryModel([]);
  await assert.rejects(run([
    call('update_plan', {
      add: [task, { ...task, objective: 'Inspect tests.' }, { ...task, objective: 'Inspect docs.' }],
    }, 'create'),
    messages => {
      const [first, second, third] = pair(messages).tool_calls!;
      return new AIMessage({ content: '', tool_calls: [first, second, { ...third, id: second.id }] });
    },
  ], executor), { name: 'ToolCallProtocolError' });
  assert.equal(executor.inputs.length, 0);
});

for (const [name, args] of [
  ['delegate_capability', {}],
  ['delegate_capability', { item: 'unknown' }],
  ['delegate_capability', { item: 'unknown', capability: 'general', objective: 'Spoofed' }],
  ['update_plan', { complete: ['unknown'], add: [task] }],
  ['update_plan', { add: [{ ...task, capability: 'missing' }] }],
  ['update_plan', { add: [{ ...task, briefing: 'Injected' }] }],
] as const) test(`${name} rejects ${JSON.stringify(args)} without side effects and allows correction`, async () => {
  const { output, supervisor, executor } = await run([
    call('update_plan', { add: [task] }, 'create'),
    call(name, args, 'invalid'),
    delegate('corrected', task, '  Check only the relevant lines.\n'),
    new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('Verified.')]));
  const feedback = supervisor.inputs[2].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'invalid');
  assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error');
  const [item] = visibleItems(supervisor.inputs[1]);
  assert.deepEqual(visibleItems(supervisor.inputs[2]), [item]);
  assert.deepEqual(output.workQueue?.items, [item]);
  assert.equal(executor.inputs.length, 1);
  const [record] = readCapabilityExecutions(output.messages);
  assert.equal(record.execution.workItemId, item.id);
  assert.equal(record.execution.briefing, '  Check only the relevant lines.\n');
});

test('a batch with an edit and a dispatch has no partial effects and can be retried', async () => {
  const { output, executor } = await run([
    call('update_plan', { add: [task] }, 'create'),
    messages => {
      const item = visibleItems(messages)[0].id;
      return new AIMessage({ content: '', tool_calls: [
        { name: 'update_plan', args: { remove: [item] }, id: 'remove' },
        { name: 'delegate_capability', args: { item }, id: 'dispatch' },
      ] });
    },
    delegate('corrected'), new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('Delivered.')]));
  assert.deepEqual(output.messages.filter(ToolMessage.isInstance).filter(m => m.status === 'error')
    .map(m => m.tool_call_id).sort(), ['dispatch', 'remove']);
  assert.equal(executor.inputs.length, 1);
  assert.equal(output.workQueue?.items[0].status, 'pending');
});

test('completion is a checklist edit, including work confirmed outside a delegation', async () => {
  const { output, executor } = await run([
    call('update_plan', { add: [task, { ...task, objective: 'Check the result.' }] }, 'create'),
    messages => call('update_plan', { complete: visibleItems(messages).map(item => item.id) }, 'complete'),
    new AIMessage('Both confirmed by the user.'),
  ]);
  assert.deepEqual(output.workQueue?.items.map(i => i.status), ['completed', 'completed']);
  assert.deepEqual(readCapabilityExecutions(output.messages), []);
  assert.equal(executor.inputs.length, 0);
});
