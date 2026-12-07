import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildAgentEventEnvelope, parseAgentServerMessage, type AgentRuntimeEvent } from '@pinpawo/agent-session';
import {
  buildOrchestratorRunInput,
  compileAgentRegistry,
  createOrchestratorGraph,
  defineInstructionDocument,
  mainConversationMessages,
  readCapabilityExecutions,
  readReplyDeliverables,
  type OrchestratorStateType,
} from '@pinpawo/pet-agent';
import { createArtifactsToolkit } from '@pinpawo-toolkit/artifacts';
import { getAgentMessageDelegationScope } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { readArtifactSource, writeArtifactDownload } from '../artifacts/files';
import { createLocalArtifactStore } from '../artifacts/localStore';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import { buildHostSessionSnapshot } from '../conversation/agentSessionSnapshot';
import { readTuiCheckpointMessages } from '../conversation/transcriptProjection';
import { rootStreamModes } from '../events/rootStreamEventAdapter';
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

const independentBriefing = 'Publish once.txt.';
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
  const independentWork = { capability: 'report', objective: 'Publish the independent file.' };
  const supervisor = new ScriptedModel([
    call('submit_work', { source: 'plan', tasks: planTasks }, 'plan-submit'),
    call('delegate_capability', { briefing: 'Publish plan.txt.' }, 'plan-delegate'),
    call('review_current', { completed: true, reason: 'The plan file was published.' }, 'plan-review'),
    new AIMessage('Plan file ready.'),
    call('submit_work', { source: 'independent', ...independentWork }, 'once-submit'),
    call('delegate_capability', { briefing: independentBriefing }, 'once-delegate'),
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
      answer: new ScriptedModel([call('plan_request', { goal: 'Publish the plan file first.' }, 'entry-plan')]),
    },
    checkpoint: new MemorySaver(),
  };
  const service = new HostGraphService();
  const run = async (requestId: 'plan' | 'once', message: string, graphConfig: AgentChannelSetup['graphConfig'],
    graphService: Parameters<typeof runAgentSessionTurn>[0]['graphService'] = service) => {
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
      request: { kind: 'user_message', requestId, message }, setup, graphService,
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
    assert.deepEqual(args, { briefing: requestId === 'once' ? independentBriefing : 'Publish plan.txt.' });
    assert.deepEqual(events.filter(event => event.type === 'tool_call.settled' && event.callId === callId),
      [{ type: 'tool_call.settled', requestId, messageId, callId, status: 'completed' }]);
    if (requestId === 'once') {
      const followUp = events.flatMap(event => event.type === 'plan.updated' ? event.plan?.items ?? [] : [])
        .filter(item => item.task === planTasks[1].objective);
      assert.ok(followUp.length > 0);
      assert.ok(followUp.every(item => item.status === 'pending'), 'independent work must not activate the saved follow-up');
    }
    return completion;
  };

  const planReply = await run('plan', 'Publish the plan file.', planConfig);
  const graph = createOrchestratorGraph(planConfig);
  const options = { configurable: { thread_id: threadId, registry } };
  const planState = (await graph.getState(options)).values as OrchestratorStateType;
  const oldPlan = structuredClone(planState.runSupervisorState);
  assert.equal(planState.messages.some(isContextCompactionMessage), false);
  assert.deepEqual(oldPlan.plan.map(({ id: _id, status, ...item }) => ({ ...item, status })),
    [{ ...planTasks[0], status: 'completed' }, { ...planTasks[1], status: 'pending' }]);

  const runner = createRunSupervisorAgent({ model: supervisor });
  const onceReply = await run('once', 'Publish only my independent report.', {
    ...planConfig, contextWindowTokens: 1_000, generationReserveTokens: 100, subagentContextWindowTokens: 32_000,
    runSupervisorRunner: { invoke: (input, config) => runner.invoke(input.work === 'once' ? input
      : { ...input, work: 'once', mode: 'entry' }, config) },
  }, {
    readThreadState: setup => service.readThreadState(setup),
    async stream(setup) {
      // Start at the existing Supervisor boundary until Entry gains an Once route.
      const seed = await service.updateState(setup, {
        ...buildOrchestratorRunInput(setup.input.messages), runUserRequest: setup.input.messages.at(-1)!.text,
      }, 'delegationBoundary');
      return createOrchestratorGraph(setup.graphConfig).stream(null, {
        configurable: { ...buildAgentGraphConfigurable(setup), ...seed.configurable },
        context: setup.input.context, streamMode: [...rootStreamModes], subgraphs: true,
      });
    },
  });

  const onceState = (await graph.getState(options)).values as OrchestratorStateType;
  assert.deepEqual(onceState.runSupervisorState, oldPlan);
  assert.ok(onceState.messages.some(isContextCompactionMessage));
  const [planFile, onceFile] = await readFiles();
  assert.deepEqual(planReply.deliverables, [planFile]);
  assert.deepEqual(onceReply.deliverables, [onceFile]);
  assert.deepEqual(readReplyDeliverables(onceState.messages.at(-1)), [onceFile]);
  const settled = readCapabilityExecutions(onceState.messages);
  assert.deepEqual(settled.map(record => [record.call.id, record.result.deliverables]),
    [['plan-delegate', [planFile]], ['once-delegate', [onceFile]]]);
  assert.equal(settled[0].execution.workItemId, oldPlan.plan[0].id);
  assert.deepEqual(settled.map(record => record.execution.briefing), ['Publish plan.txt.', independentBriefing]);
  assert.ok(!oldPlan.plan.some(item => item.id === settled[1].execution.workItemId));
});

for (const first of ['plan', 'once'] as const) test(`one Host reply delivers Plan and Once files after ${first} runs first and context compacts`, async (t) => {
  const threadId = `mixed-attachments-${first}`;
  const { directory, registry, readFiles } = await attachmentFixture(t, threadId);
  const request = 'Publish the plan file and the independent verification file. Attach both files to your reply.';
  const planTask = { capability: 'report', objective: 'Publish the plan file.' };
  const independentWork = { capability: 'report', objective: 'Publish the independent file.' };
  const plan = [
    call('submit_work', { source: 'plan', tasks: [planTask] }, 'submit-plan'),
    call('delegate_capability', {}, 'delegate-plan'),
    call('review_current', { completed: true, reason: 'The plan file was published.' }, 'review-plan'),
  ];
  const once = [
    call('submit_work', { source: 'independent', ...independentWork }, 'submit-once'),
    call('delegate_capability', { briefing: independentBriefing }, 'delegate-once'),
  ];
  // Keep the first settled execution outside the compactor's recent suffix.
  const discovery = Array.from({ length: 3 }, (_, i) => call('capability_details', { names: ['report'] }, `details-${i}`));
  const sources = first === 'plan' ? ['plan', 'once'] : ['once', 'plan'];
  const supervisor = new ScriptedModel([
    ...(first === 'plan' ? [...plan, ...discovery, ...once] : [...once, ...discovery, ...plan]),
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
    ];
  }));
  const graphConfig = {
    models: {
      act: supervisor, subagent: capability,
      answer: new ScriptedModel([call('plan_request', { goal: request }, 'entry-plan')]),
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
  assert.ok(state.messages.some(isContextCompactionMessage));
  const files = await readFiles();
  const expected = first === 'plan' ? files : [...files].reverse();
  const completion = events.find(event => event.type === 'message.completed');
  assert.ok(completion);
  assert.deepEqual(completion.deliverables, expected);
  assert.deepEqual(readReplyDeliverables(state.messages.at(-1)), expected);
  assert.deepEqual(readCapabilityExecutions(state.messages).map(({ call, metadata, execution, result }) =>
    [call.id, call.args, metadata.runId, execution.briefing, result.deliverables]), sources.map((source, index) =>
    [`delegate-${source}`, source === 'once' ? { briefing: independentBriefing } : {}, state.runId,
      source === 'once' ? independentBriefing : '', [expected[index]]]));
});

test('Host continue after reopening FileSaver restores Worker evidence without exposing it in the session', async (t) => {
  const threadId = 'plan-worker-after-restart';
  const directory = await mkdtemp(join(tmpdir(), 'pinpawo-worker-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkpointPath = join(directory, 'checkpoints.json');
  const privateEvidence = 'worker-only-evidence-b37';
  const publicDelivery = 'Inspected the report. Its contents need verification.';
  const task = { capability: 'report', objective: 'Inspect the report and verify its contents.' };
  const inspection = call('inspect_report', {}, 'inspect-before-restart');
  let inspections = 0;
  const inspectReport = tool(() => {
    inspections++;
    return privateEvidence;
  }, { name: 'inspect_report', description: 'Inspect the report.', schema: z.object({}) });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'inspection', description: 'Report inspection.', tools: [{ tool: inspectReport }] }],
    capabilities: [{ name: task.capability, description: 'Verify reports.', uses: ['inspection'],
      instructions: defineInstructionDocument({ content: task.objective }) }],
  });
  const modelDeps = { ...createTestModelServerDeps(), runtimeConfig: buildHostRuntimeConfig(directory) };
  let retryInput: BaseMessage[] | undefined;

  function assertStoredExchange(messages: BaseMessage[], execution: ReturnType<typeof readCapabilityExecutions>[number]) {
    const workerExchange = messages.filter(message => AIMessage.isInstance(message)
      ? message.tool_calls?.some(toolCall => toolCall.name === 'inspect_report')
      : ToolMessage.isInstance(message) && message.name === 'inspect_report');
    const [savedCall, savedReceipt] = workerExchange;
    assert.ok(AIMessage.isInstance(savedCall) && ToolMessage.isInstance(savedReceipt));
    assert.deepEqual(savedCall.tool_calls, inspection.tool_calls);
    assert.deepEqual([savedReceipt.tool_call_id, savedReceipt.text], ['inspect-before-restart', privateEvidence]);
    const scope = {
      lane: 'capability:report', runId: execution.metadata.runId, delegationId: execution.execution.delegationId,
    };
    assert.deepEqual(workerExchange.map(getAgentMessageDelegationScope), [scope, scope]);
  }

  async function run(checkpoint: FileSaver, requestId: string, message: string, reply: string,
    models: AgentChannelSetup['graphConfig']['models']) {
    const setup: AgentChannelSetup = {
      graphConfig: { checkpoint, models }, registry,
      input: { threadId, messages: [new HumanMessage(message)], context: { workdir: directory } },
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
    const snapshot = buildHostSessionSnapshot({ sessionId: threadId, kind: 'chat',
      messages: readTuiCheckpointMessages(state.messages), currentPlan: state.currentPlan, deps: modelDeps });
    assert.ok(snapshot.session.timeline.some(entry => entry.type === 'message' && entry.text === reply));
    assert.equal(snapshot.session.timeline.some(entry => entry.type === 'message'
      && entry.toolCalls?.some(toolCall => toolCall.name === 'inspect_report')), false);
    assert.equal(JSON.stringify(snapshot).includes(privateEvidence), false);
    assert.equal(events.some(event => event.type === 'message.tool_calls'
      && event.toolCalls.some(toolCall => toolCall.name === 'inspect_report')), false);
    const persisted = await createOrchestratorGraph(setup.graphConfig).getState({ configurable: buildAgentGraphConfigurable(setup) });
    const { messages: canonicalMessages } = persisted.values as OrchestratorStateType;
    const mainMessages = mainConversationMessages(canonicalMessages);
    assert.equal(mainMessages.some(message => getAgentMessageDelegationScope(message) !== null), false);
    assert.equal(JSON.stringify(mainMessages).includes(privateEvidence), false);
    return { ...state, canonicalMessages, events };
  }

  const before = new FileSaver(checkpointPath);
  before.acquireHostWriterLease('before-restart');
  const first = await run(before, 'initial', task.objective, 'The report still needs verification.', {
    answer: new ScriptedModel([call('plan_request', { goal: task.objective }, 'entry-plan')]),
    act: new ScriptedModel([
      call('submit_work', { source: 'plan', tasks: [task] }, 'submit-plan'),
      call('delegate_capability', { briefing: 'Inspect the report.' }, 'inspect-report'),
      new AIMessage('The report still needs verification.'),
    ]),
    subagent: new ScriptedModel([inspection, new AIMessage(publicDelivery)]),
  }).finally(() => before.releaseHostWriterLease());
  const [firstExecution] = readCapabilityExecutions(first.canonicalMessages);
  assert.ok(firstExecution);
  assert.equal(firstExecution.result.delivery?.text, publicDelivery);
  assertStoredExchange(first.canonicalMessages, firstExecution);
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
        call('delegate_capability', { briefing: 'Verify the contents of the report.' }, 'verify-report'),
        call('review_current', { completed: true, reason: 'The report was verified.' }, 'accept-report'),
        new AIMessage('Verification complete.'),
      ]),
      subagent: new ScriptedModel([messages => {
        retryInput = messages;
        return new AIMessage('Verified the report.');
      }]),
    });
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
  assert.equal(inspections, 1);
  assert.equal(second.events.some(event => event.type === 'operation' && event.operation.source?.toolName === 'inspect_report'), false);
  assert.equal(JSON.stringify(second.events).includes(privateEvidence), false);
  const executions = readCapabilityExecutions(second.messages);
  assert.deepEqual(executions.map(({ call, execution }) => [call.id, execution.workItemId]), [
    ['inspect-report', pendingItem.id], ['verify-report', pendingItem.id],
  ]);
  assert.notEqual(executions[0].metadata.runId, executions[1].metadata.runId);
  assertStoredExchange(second.canonicalMessages, executions[1]);
  assert.equal(second.currentPlan?.items[0]?.status, 'completed');
});
