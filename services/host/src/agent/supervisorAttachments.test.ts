import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildAgentEventEnvelope, parseAgentServerMessage, type AgentRuntimeEvent } from '@pinpawo/agent-session';
import {
  compileAgentRegistry,
  createOrchestratorGraph,
  defineInstructionDocument,
  markToolResultAttachment,
  readCapabilityExecutions,
  readReplyDeliverables,
  type OrchestratorStateType,
} from '@pinpawo/pet-agent';
import { createArtifactsToolkit } from '@pinpawo-toolkit/artifacts';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { planWorkForFixture } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { readArtifactSource, writeArtifactDownload } from '../artifacts/files';
import { createLocalArtifactStore } from '../artifacts/localStore';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import { buildHostSessionSnapshot } from '../conversation/agentSessionSnapshot';
import { readTuiCheckpointMessages } from '../conversation/transcriptProjection';
import { FileSaver } from '../fileSaver';
import { createInflightOperationRun } from '../inflightOperationRun';
import { projectToolOperationEvent } from '../serverOperationEvents';
import { createTestModelServerDeps } from '../testing/modelProfiles';
import type { AgentChannelSetup } from './agentChannel';
import { buildAgentGraphConfigurable, HostGraphService } from './agentGraphService';
import { runAgentSessionTurn } from './chatSessionAdapter';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

function delegate(task: { capability: string; objective: string }, callId: string, briefing?: string) {
  return (messages: BaseMessage[]) => call('delegate_capability', planWorkForFixture(messages, task, briefing), callId);
}

function complete(task: { capability: string; objective: string }, callId: string) {
  return (messages: BaseMessage[]) => call('update_plan', { complete: [planWorkForFixture(messages, task).item] }, callId);
}

class ScriptedModel extends BaseChatModel {
  constructor(private readonly replies: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>) { super({}); }
  _llmType() { return 'supervisor-attachments-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const reply = this.replies.shift();
    assert.ok(reply, 'unexpected model call');
    const message = typeof reply === 'function' ? reply(messages) : reply;
    return { generations: [{ message, text: message.text }] };
  }
}

const onceBriefing = 'Publish once.txt.';
const fileContents = { 'plan.txt': 'Reviewed plan evidence.', 'once.txt': 'Independent verification evidence.' };

async function attachmentFixture(t: TestContext, threadId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'pinpawo-supervisor-attachments-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all(Object.entries(fileContents).map(([name, content]) => writeFile(join(directory, name), content)));
  const store = createLocalArtifactStore({ workspacesDir: directory, workspaceId: 'test' });
  const registry = compileAgentRegistry({
    toolkits: [createArtifactsToolkit({ store, sourceReader: readArtifactSource, downloadWriter: writeArtifactDownload })],
    capabilities: [{
      name: 'report', description: 'Publish a report.', uses: ['artifacts'],
      instructions: defineInstructionDocument({ content: 'Publish requested local files.' }),
    }],
  });
  const readFiles = async () => {
    const published = await store.list(threadId);
    return Promise.all((['plan.txt', 'once.txt'] as const).map(async name => {
      const ref = published.find(ref => ref.name === name);
      assert.ok(ref);
      const fetched = await store.fetch(ref.uri);
      assert.ok('body' in fetched);
      assert.equal(await new Response(fetched.body).text(), fileContents[name]);
      return { uri: ref.uri, title: ref.title };
    }));
  };
  return { directory, registry, readFiles };
}

test('Plan and Once publish separate files through the same reply and tool event protocol', async (t) => {
  const threadId = 'supervisor-attachments';
  const { directory, registry, readFiles } = await attachmentFixture(t, threadId);
  const planTasks = [{ capability: 'report', objective: 'Publish the plan file.' },
    { capability: 'report', objective: 'Leave the follow-up pending.' }];
  const onceTask = { capability: 'report', objective: 'Publish the independent file.' };
  const supervisor = new ScriptedModel([
    call('update_plan', { add: planTasks }, 'plan-add'),
    delegate(planTasks[0], 'plan-delegate', 'Publish plan.txt.'),
    complete(planTasks[0], 'plan-complete'),
    new AIMessage('Plan file ready.'),
    call('update_plan', { add: [onceTask] }, 'once-add'),
    delegate(onceTask, 'once-delegate', onceBriefing),
    complete(onceTask, 'once-complete'),
    new AIMessage({ content: 'Independent file ready.', additional_kwargs: {
      deliverables: [{ uri: 'artifact://invented/reference' }],
    } }),
  ]);
  const capability = new ScriptedModel([
    call('publish_artifact', { path: 'plan.txt', title: 'Plan file' }, 'publish-plan'),
    new AIMessage(fileContents['plan.txt']),
    new AIMessage({
      ...call('publish_artifact', { path: 'once.txt', title: 'Once file' }, 'publish-once'),
      usage_metadata: { input_tokens: 1_200, output_tokens: 10, total_tokens: 1_210 },
    }),
    new AIMessage(fileContents['once.txt']),
  ]);
  const summarizer = new ScriptedModel([new AIMessage('One accepted plan item and a remaining follow-up.')]);
  const planConfig = {
    models: {
      act: supervisor, subagent: capability, observe: summarizer,
      answer: new ScriptedModel([
        call('plan_request', { goal: 'Publish the plan file first.' }, 'entry-plan'),
        call('delegate_once', { objective: 'Publish only my independent report.' }, 'entry-once'),
      ]),
    },
    checkpoint: new MemorySaver(),
  };
  const service = new HostGraphService();
  const run = async (requestId: 'plan' | 'once', message: string, graphConfig: AgentChannelSetup['graphConfig']) => {
    const history = requestId === 'plan'
      ? Array.from({ length: 12 }, (_, index) => new AIMessage({ id: `history-${index}`, content: `Previous note ${index}.` }))
      : [];
    const setup: AgentChannelSetup = {
      graphConfig, registry,
      input: { threadId, messages: [...history, new HumanMessage(message)], context: { workdir: directory } },
    };
    const events: AgentRuntimeEvent[] = [];
    const publishEvents: string[] = [];
    const result = await runAgentSessionTurn({
      request: { kind: 'user_message', requestId, message }, setup, graphService: service,
      isCurrent: () => true, emitEvent: event => events.push(event),
      projectToolEvent: ({ name, event }) => { if (name === 'publish_artifact') publishEvents.push(event); },
    });
    assert.deepEqual(result, { status: 'completed', reply: requestId === 'plan' ? 'Plan file ready.' : 'Independent file ready.' });
    assert.deepEqual(publishEvents, ['on_tool_start', 'on_tool_end']);
    const completion = events.find(event => event.type === 'message.completed');
    assert.ok(completion);
    const wireCompletion = JSON.stringify(buildAgentEventEnvelope(completion));
    assert.deepEqual(parseAgentServerMessage(wireCompletion), JSON.parse(wireCompletion));
    const handoffs = events.filter(event => event.type === 'message.tool_calls')
      .flatMap(event => event.toolCalls.filter(call => call.name === 'delegate_capability')
        .map(call => ({ messageId: event.messageId, callId: call.id, args: call.args })));
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].callId, `${requestId}-delegate`);
    const { callId, messageId, args } = handoffs[0];
    const selected = events.flatMap(event => event.type === 'plan.updated' ? event.plan?.items ?? [] : [])
      .find(item => item.status === 'active' && item.task === (requestId === 'once' ? onceTask : planTasks[0]).objective);
    assert.ok(selected);
    assert.deepEqual(args, { item: selected.id, briefing: requestId === 'once' ? onceBriefing : 'Publish plan.txt.' });
    assert.deepEqual(events.filter(event => event.type === 'tool_call.settled' && event.callId === callId),
      [{ type: 'tool_call.settled', requestId, messageId, callId, status: 'completed' }]);
    if (requestId === 'once') {
      const followUp = events.flatMap(event => event.type === 'plan.updated' ? event.plan?.items ?? [] : [])
        .filter(item => item.task === planTasks[1].objective);
      assert.ok(followUp.length > 0);
      assert.ok(followUp.every(item => item.status === 'pending'), 'dispatch by ID must not activate a different pending item');
    }
    return completion;
  };

  const planReply = await run('plan', 'Publish the plan file.', planConfig);
  const graph = createOrchestratorGraph(planConfig);
  const options = { configurable: { thread_id: threadId, registry } };
  const planState = (await graph.getState(options)).values as OrchestratorStateType;
  const oldQueue = structuredClone(planState.workQueue);
  assert.ok(oldQueue);
  assert.equal(planState.workQueueRunId, planState.runId);
  assert.equal(planState.messages.some(isContextCompactionMessage), false);
  assert.deepEqual(oldQueue.items.map(({ id: _id, status, ...item }) => ({ ...item, status })),
    [{ ...planTasks[0], status: 'completed' }, { ...planTasks[1], status: 'pending' }]);

  const onceReply = await run('once', 'Publish only my independent report.', {
    ...planConfig, contextWindowTokens: 1_000, generationReserveTokens: 100, subagentContextWindowTokens: 32_000,
  });

  const onceState = (await graph.getState(options)).values as OrchestratorStateType;
  assert.ok(onceState.workQueue);
  assert.equal(onceState.workQueueRunId, onceState.runId);
  assert.equal(onceState.workQueue.idPrefix, oldQueue.idPrefix);
  const [followUp, independent] = onceState.workQueue.items;
  assert.deepEqual(onceState.workQueue.items, [oldQueue.items[1], { ...onceTask, id: independent.id, status: 'completed' }]);
  assert.ok(![oldQueue.items[0].id, followUp.id].includes(independent.id));
  assert.ok(onceState.messages.some(isContextCompactionMessage));
  const [planFile, onceFile] = await readFiles();
  assert.deepEqual(planReply.deliverables, [planFile]);
  assert.deepEqual(onceReply.deliverables, [onceFile]);
  assert.deepEqual(readReplyDeliverables(onceState.messages.at(-1)), [onceFile]);
  const settled = readCapabilityExecutions(onceState.messages);
  assert.deepEqual(settled.map(record => [record.call.id, record.result.deliverables]),
    [['plan-delegate', [planFile]], ['once-delegate', [onceFile]]]);
  assert.equal(settled[0].execution.workItemId, oldQueue.items[0].id);
  assert.deepEqual(settled.map(record => record.execution.briefing), ['Publish plan.txt.', onceBriefing]);
  assert.equal(settled[1].execution.workItemId, independent.id);
});

for (const first of ['plan', 'once'] as const) test(`one Host reply delivers Plan and Once files after ${first} runs first and context compacts`, async (t) => {
  const threadId = `mixed-attachments-${first}`;
  const { directory, registry, readFiles } = await attachmentFixture(t, threadId);
  const request = 'Publish the plan file and the independent verification file. Attach both files to your reply.';
  const planTask = { capability: 'report', objective: 'Publish the plan file.' };
  const onceTask = { capability: 'report', objective: 'Publish the independent file.' };
  const plan = [
    call('update_plan', { add: [planTask] }, 'add-plan'),
    delegate(planTask, 'delegate-plan'),
    complete(planTask, 'complete-plan'),
  ];
  const once = [
    call('update_plan', { add: [onceTask] }, 'add-once'),
    delegate(onceTask, 'delegate-once', onceBriefing),
  ];
  // Four checks and the second publication fill the ten-message main suffix.
  // Private Supervisor calls do not count towards it.
  const checks = Array.from({ length: 4 }, (_, i) => `check-${i}`);
  const inspections = checks.flatMap(id => {
    const task = { capability: 'report', objective: 'Check the publication ' + id };
    return [call('update_plan', { add: [task] }, 'add-' + id), delegate(task, id)];
  });
  const sources = first === 'plan' ? ['plan', 'once'] : ['once', 'plan'];
  const supervisor = new ScriptedModel([
    ...(first === 'plan' ? plan : once), ...inspections, ...(first === 'plan' ? once : plan),
    new AIMessage({ content: 'Both files are ready.',
      additional_kwargs: { deliverables: [{ uri: 'artifact://invented/reference' }] } }),
  ]);
  const capability = new ScriptedModel(sources.flatMap((source, index) => {
    const fileName = source === 'plan' ? 'plan.txt' : 'once.txt';
    const publication = call('publish_artifact', {
      path: fileName, title: source === 'plan' ? 'Plan file' : 'Once file',
    }, `publish-${source}`);
    return [
      index === 0 ? publication : new AIMessage({ ...publication, usage_metadata: {
        input_tokens: 1_200, output_tokens: 10, total_tokens: 1_210,
      } }),
      new AIMessage(fileContents[fileName]),
      ...(index === 0 ? checks.map(() => new AIMessage('Publication checked.')) : []),
    ];
  }));
  const graphConfig = {
    models: {
      act: supervisor, subagent: capability,
      answer: new ScriptedModel([first === 'plan'
        ? call('plan_request', { goal: request }, 'entry-plan')
        : call('delegate_once', { objective: request }, 'entry-once')]),
      observe: new ScriptedModel([new AIMessage('Earlier publication context.')]),
    },
    checkpoint: new MemorySaver(),
    contextWindowTokens: 1_000, generationReserveTokens: 100, subagentContextWindowTokens: 32_000,
  };
  const setup: AgentChannelSetup = {
    graphConfig, registry, input: { threadId, messages: [new HumanMessage(request)], context: { workdir: directory } },
  };
  const events: AgentRuntimeEvent[] = [];
  const result = await runAgentSessionTurn({
    request: { kind: 'user_message', requestId: threadId, message: request },
    setup, graphService: new HostGraphService(), isCurrent: () => true, emitEvent: event => events.push(event),
  });
  assert.deepEqual(result, { status: 'completed', reply: 'Both files are ready.' });
  const state = (await createOrchestratorGraph(graphConfig).getState({ configurable: {
    thread_id: threadId, registry,
  } })).values as OrchestratorStateType;
  assert.ok(state.workQueue);
  const queue = state.workQueue.items;
  assert.equal(queue.length, checks.length + 2);
  assert.equal(queue[0].objective, first === 'plan' ? planTask.objective : onceTask.objective);
  assert.ok(state.messages.some(isContextCompactionMessage));
  const files = await readFiles();
  const expected = first === 'plan' ? files : [...files].reverse();
  const completion = events.find(event => event.type === 'message.completed');
  assert.ok(completion);
  assert.deepEqual(completion.deliverables, expected);
  assert.deepEqual(readReplyDeliverables(state.messages.at(-1)), expected);
  const executions = readCapabilityExecutions(state.messages);
  assert.deepEqual(executions.map(record => record.call.id), [`delegate-${sources[0]}`, ...checks, `delegate-${sources[1]}`]);
  assert.deepEqual(executions.filter(record => record.result.deliverables?.length).map(({ call, metadata, execution, result }) =>
    [call.id, call.args, metadata.runId, execution.briefing, result.deliverables]), sources.map((source, index) =>
    [`delegate-${source}`, { item: queue.at(index ? -1 : 0)!.id, ...(source === 'once' && { briefing: onceBriefing }) }, state.runId,
      source === 'once' ? onceBriefing : '', [expected[index]]]));
});

test('repeated manual compaction preserves the main delivery and live result reference after a catalog change', async () => {
  const service = new HostGraphService();
  const report = { capability: 'report', objective: 'Read the report.' };
  const followup = { capability: 'report', objective: 'Check the totals.' };
  const request = 'Start with the report.';
  const setup: AgentChannelSetup = {
    registry: compileAgentRegistry({ toolkits: [], capabilities: [{
      name: report.capability, description: 'Verify reports.', uses: [],
      instructions: defineInstructionDocument({ content: report.objective }),
    }] }),
    graphConfig: {
      checkpoint: new MemorySaver(),
      models: {
        answer: new ScriptedModel([call('plan_request', { goal: report.objective }, 'entry')]),
        act: new ScriptedModel([
          call('update_plan', { add: [report, followup] }, 'add'),
          delegate(report, 'read'), complete(report, 'complete'), new AIMessage('Ready for verification.'),
        ]),
        subagent: new ScriptedModel([new AIMessage('Reported total is 37.')]),
      },
    },
    input: { threadId: 'manual-compact', messages: [new HumanMessage(request)],
      context: { workdir: '/workspace/manual', systemPromptSections: [{ id: 'host:pet', content: 'private-host-12' }] } },
  };
  const events: AgentRuntimeEvent[] = [];
  await runAgentSessionTurn({
    request: { kind: 'user_message', requestId: 'read-report', message: request },
    setup, graphService: service, isCurrent: () => true, emitEvent: event => events.push(event),
  });
  const completion = events.find(event => event.type === 'message.completed');
  assert.ok(completion);
  const before = await service.readThreadState(setup);
  const target = before.currentPlan?.items.find(item => item.status === 'pending');
  const receipt = before.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'read');
  const delivery = readCapabilityExecutions(before.messages)[0]?.result.delivery;
  assert.ok(target && delivery && receipt?.id);
  assert.deepEqual(completion.resultReferences, [{ id: receipt.id, title: delivery.task, text: delivery.text }]);
  // A text-only Worker publishes its own final turn. Public references still address the main receipt.
  const evidence = before.messages.filter(message => getAgentMessageMetadata(message).lane === 'evidence');
  assert.deepEqual(evidence.map(message => message.text), [delivery.text]);
  assert.ok(AIMessage.isInstance(evidence[0]) && evidence[0].id && evidence[0].id !== receipt.id);
  const purpose = 'Report totals for verification';
  const reference = { source: 'D1', purpose, work_item_id: target.id };
  setup.graphConfig.models.observe = new ScriptedModel([
    messages => {
      const input = messages.map(message => message.text).join('\n');
      assert.ok(input.includes(target.id) && input.includes(target.task));
      assert.ok(!input.includes('private-host-12'));
      assert.ok(input.includes(delivery.text));
      return new AIMessage(JSON.stringify({ summary: 'Verification pending.', references: [reference] }));
    },
    messages => {
      assert.ok(messages.some(message => message.text.includes(purpose)));
      assert.ok(!messages.some(message => message.text.includes(delivery.text)));
      return new AIMessage(JSON.stringify({ summary: 'Still pending.', references: [reference] }));
    },
  ]);
  const compact = async (extra: number) => {
    await service.updateState(setup, { messages: Array.from({ length: extra }, (_, i) => new HumanMessage(`Later ${i}`)) });
    assert.equal(await service.compactThread(setup), true);
    const state = await new HostGraphService().readThreadState(setup);
    assert.deepEqual(state.currentPlan, before.currentPlan);
    assert.deepEqual(readCapabilityExecutions(state.messages).map(record => record.result.delivery), [delivery]);
    assert.deepEqual(state.messages.filter(message => getAgentMessageMetadata(message).lane === 'evidence')
      .map(message => message.id), [evidence[0].id]);
    const transcript = readTuiCheckpointMessages(state.messages);
    const replies = transcript.filter(message => message.id === completion.messageId);
    assert.deepEqual(replies.map(reply => reply.resultReferences), [completion.resultReferences]);
    assert.deepEqual(transcript.flatMap(message => message.toolCalls ?? []).filter(call => call.id === 'read')
      .map(call => call.status), ['completed']);
    const summary = state.messages.find(isContextCompactionMessage);
    assert.ok(summary);
    assert.deepEqual(getAgentMessageMetadata(summary).deliveryReferences,
      [{ message_id: receipt.id, work_item_id: target.id, purpose }]);
  };
  await compact(12);
  setup.input.allowedCapabilityNames = [];
  setup.input.context = { ...setup.input.context, workdir: '/workspace/other' };
  await compact(1);
});

test('Host continue after reopening FileSaver restores Worker evidence without exposing it in the session', async (t) => {
  const threadId = 'plan-worker-after-restart';
  const directory = await mkdtemp(join(tmpdir(), 'pinpawo-worker-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkpointPath = join(directory, 'checkpoints.json');
  const privateEvidence = 'worker-only-evidence-b37';
  const privateFileData = Buffer.from('%PDF-1.5\nworker-only-report-b37').toString('base64');
  const publicDelivery = 'Inspected the report. Its contents need verification.';
  const task = { capability: 'report', objective: 'Inspect the report and verify its contents.' };
  const inspection = call('inspect_report', {}, 'inspect-before-restart');
  let inspections = 0;
  const inspectReport = tool((_args, runtime: ToolRuntime) => {
    inspections++;
    return new Command({ update: { messages: [
      new ToolMessage({ name: 'inspect_report', tool_call_id: runtime.toolCallId!, content: privateEvidence }),
      markToolResultAttachment(new HumanMessage({
        id: 'inspected-report-file', content: [{ type: 'file', mimeType: 'application/pdf', data: privateFileData }],
        response_metadata: { output_version: 'v1' },
      }), runtime.toolCallId!),
    ] } });
  }, { name: 'inspect_report', description: 'Inspect the report.', schema: z.object({}) });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'inspection', description: 'Report inspection.', tools: [{ tool: inspectReport }] }],
    capabilities: [{ name: task.capability, description: 'Verify reports.', uses: ['inspection'],
      instructions: defineInstructionDocument({ content: task.objective }) }],
  });
  const modelDeps = { ...createTestModelServerDeps(), runtimeConfig: buildHostRuntimeConfig(directory) };
  let retryInput: BaseMessage[] | undefined;

  async function run(checkpoint: FileSaver, requestId: string, message: string, reply: string,
    models: AgentChannelSetup['graphConfig']['models'], sessionThreadId = threadId) {
    const setup: AgentChannelSetup = {
      graphConfig: { checkpoint, models }, registry,
      input: { threadId: sessionThreadId, messages: [new HumanMessage(message)], context: { workdir: directory } },
    };
    const graphService = new HostGraphService();
    const operationRun = createInflightOperationRun(requestId);
    const events: AgentRuntimeEvent[] = [];
    const result = await runAgentSessionTurn({
      request: { kind: 'user_message', requestId, message }, setup, graphService,
      isCurrent: () => true, emitEvent: event => events.push(event),
      projectToolEvent: payload => projectToolOperationEvent({ run: operationRun, payload, log: () => {} }),
    });
    assert.deepEqual(result, { status: 'completed', reply });
    const state = await graphService.readThreadState(setup);
    const snapshot = buildHostSessionSnapshot({ sessionId: sessionThreadId, kind: 'chat',
      messages: readTuiCheckpointMessages(state.messages), currentPlan: state.currentPlan, deps: modelDeps });
    assert.ok(snapshot.session.timeline.some(entry => entry.type === 'message' && entry.text === reply));
    assert.equal(snapshot.session.timeline.some(entry => entry.type === 'message'
      && entry.toolCalls?.some(toolCall => toolCall.name === 'inspect_report')), false);
    assert.equal(JSON.stringify(snapshot).includes(privateEvidence), false);
    assert.equal(events.some(event => event.type === 'message.tool_calls'
      && event.toolCalls.some(toolCall => toolCall.name === 'inspect_report')), false);
    const persisted = await createOrchestratorGraph(setup.graphConfig).getState({ configurable: buildAgentGraphConfigurable(setup) });
    const rootState = JSON.stringify(persisted.values);
    for (const marker of [privateEvidence, privateFileData, 'inspect-before-restart']) {
      assert.equal(rootState.includes(marker), false, 'Worker tool exchange must stay out of the Root checkpoint');
    }
    return { ...state, events };
  }

  const before = new FileSaver(checkpointPath);
  before.acquireHostWriterLease('before-restart');
  const first = await run(before, 'initial', task.objective, 'The report still needs verification.', {
    answer: new ScriptedModel([call('plan_request', { goal: task.objective }, 'entry-plan')]),
    act: new ScriptedModel([
      call('update_plan', { add: [task] }, 'add-plan'),
      delegate(task, 'inspect-report', 'Inspect the report.'),
      new AIMessage('The report still needs verification.'),
    ]),
    subagent: new ScriptedModel([inspection, new AIMessage(publicDelivery)]),
  }).finally(() => before.releaseHostWriterLease());
  const [firstExecution] = readCapabilityExecutions(first.messages);
  assert.ok(firstExecution);
  assert.equal(firstExecution.result.delivery?.text, publicDelivery);
  assert.ok(first.events.some(event => event.type === 'operation' && event.operation.source?.toolName === 'inspect_report'));
  assert.equal(JSON.stringify(first.events.filter(event => event.type !== 'operation')).includes(privateEvidence), false);
  const pendingItem = first.currentPlan?.items[0];
  assert.ok(pendingItem);
  assert.equal(pendingItem.status, 'active');

  const reopened = new FileSaver(checkpointPath);
  reopened.acquireHostWriterLease('after-restart');
  let second: Awaited<ReturnType<typeof run>>;
  try {
    await reopened.runHostStartupMaintenance();
    second = await run(reopened, 'continued', 'Continue with verification.', 'Verification complete.', {
      answer: new ScriptedModel([call('continue', {}, 'entry-continue')]),
      act: new ScriptedModel([
        delegate(task, 'verify-report', 'Verify the contents of the report.'),
        complete(task, 'complete-report'),
        new AIMessage('Verification complete.'),
      ]),
      subagent: new ScriptedModel([messages => {
        retryInput = messages;
        return new AIMessage('Verified the report.');
      }]),
    });

    const unrelatedThreadId = 'unrelated-host-session';
    const unrelatedReply = 'This separate session is retained.';
    await run(reopened, 'unrelated', 'Keep this session separate.', unrelatedReply, {
      answer: new ScriptedModel([new AIMessage(unrelatedReply)]), act: new ScriptedModel([]),
    }, unrelatedThreadId);

    let storedWorkerExchange = false;
    const rootConfig = { configurable: { thread_id: threadId } };
    assert.ok(await reopened.getTuple(rootConfig));
    for await (const { config, checkpoint } of reopened.list(rootConfig)) {
      const messages = checkpoint.channel_values.messages;
      if (!Array.isArray(messages) || !messages.some(message => ToolMessage.isInstance(message)
        && message.tool_call_id === 'inspect-before-restart' && message.text === privateEvidence)) continue;
      assert.equal(config.configurable?.thread_id, threadId);
      assert.ok(config.configurable?.checkpoint_ns, 'Worker exchange belongs to a child checkpoint');
      storedWorkerExchange = true;
    }
    assert.equal(storedWorkerExchange, true, 'the parent thread owns the Worker checkpoint');

    await reopened.deleteThread(threadId);
    assert.equal(await reopened.getTuple(rootConfig), undefined);
    assert.ok(await reopened.getTuple({ configurable: { thread_id: unrelatedThreadId } }));
    for await (const { config } of reopened.list({})) {
      assert.equal(config.configurable?.thread_id, unrelatedThreadId, 'no Worker checkpoint survives parent deletion');
    }
  } finally {
    reopened.releaseHostWriterLease();
  }

  assert.ok(retryInput);
  const inheritedCalls = retryInput.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .filter(toolCall => toolCall.name === 'inspect_report');
  assert.deepEqual(inheritedCalls, inspection.tool_calls);
  const inheritedReceipts = retryInput.filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) && message.name === 'inspect_report');
  assert.deepEqual(inheritedReceipts.map(receipt => [receipt.tool_call_id, receipt.text]),
    [['inspect-before-restart', privateEvidence]]);
  const receiptIndex = retryInput.indexOf(inheritedReceipts[0]);
  const request = retryInput[receiptIndex - 1];
  const attachment = retryInput[receiptIndex + 1];
  assert.ok(AIMessage.isInstance(request) && HumanMessage.isInstance(attachment));
  assert.deepEqual(request.tool_calls, inspection.tool_calls);
  assert.equal(attachment.id, 'inspected-report-file');
  assert.deepEqual(attachment.content, [{ type: 'file', mimeType: 'application/pdf', data: privateFileData }]);
  assert.equal(inspections, 1);
  assert.equal(second.events.some(event => event.type === 'operation' && event.operation.source?.toolName === 'inspect_report'), false);
  assert.equal(JSON.stringify(second.events).includes(privateEvidence), false);
  const executions = readCapabilityExecutions(second.messages);
  assert.deepEqual(executions.map(({ call, execution }) => [call.id, execution.workItemId]), [
    ['inspect-report', pendingItem.id], ['verify-report', pendingItem.id],
  ]);
  assert.notEqual(executions[0].metadata.runId, executions[1].metadata.runId);
  assert.equal(executions[0].messageId, firstExecution.messageId);
  assert.notEqual(executions[0].messageId, executions[1].messageId);
  const turns = [[first.events, publicDelivery], [second.events, 'Verified the report.']] as const;
  const workerNamespaces = turns.map(([events, expected]) => {
    const texts = events.filter(event => event.type === 'subagent.message.completed');
    assert.deepEqual(texts.map(event => event.text), [expected]);
    const [capability, workItemScope, ...descendants] = texts[0].namespace;
    assert.equal(capability, 'capability');
    assert.match(workItemScope, /^worker-[0-9a-f]{24}$/);
    assert.deepEqual(descendants, []);
    assert.equal(JSON.stringify(texts).includes(privateFileData), false);
    return workItemScope;
  });
  assert.equal(workerNamespaces[0], workerNamespaces[1]);
  assert.equal(second.currentPlan?.items[0]?.status, 'completed');
});
