import { queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import type { AgentModels } from '../../../types/agent';
import { buildToolAuthorizationRecord, exactAuthorization } from '../../../autoReview/reviewAuthorizations';
import { ReviewPolicies } from '../../../autoReview/reviewPolicies';
import { defineInstructionDocument } from '../../../types/capability';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { createRunSupervisorAgent } from '../runSupervisor/agent';
import { buildAgentRunnableConfig } from '../../runAgent';
import { isDelegationBriefingMessage, materializeDelegation } from '../delegation';
import { readCapabilityExecutionPairs, readCapabilityExecutions } from '../executionMessages';
import { buildReviewCommand, readPendingInterrupt } from '../interrupt';
import { compileAgentRegistry } from '../registry';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { planWorkForFixture, withScriptedDelegation } from '../runSupervisor/testing';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../state';
import { getInvokeOptions } from './config';
import { createOrchestratorGraph } from './graph';
import { createDelegationBoundary } from './nodes/delegationBoundary';

function fixture() {
  const objective = randomUUID();
  const secondObjective = randomUUID();
  const delivery = [randomUUID(), randomUUID()];
  const toolRuns: string[] = [];
  const entryInputs: BaseMessage[][] = [];
  const supervisorInputs: RunSupervisorInput[] = [];
  const responses = delivery.flatMap((text, index) => [
    new AIMessage({ content: '', tool_calls: [{
      id: `evidence-${index}`, name: 'record_evidence', args: { value: text },
    }] }),
    new AIMessage(text),
  ]);
  class Executor extends BaseChatModel {
    _llmType() { return 'delegation-boundary-test'; }
    bindTools() { return this; }
    async _generate() {
      const message = responses.shift();
      assert.ok(message, 'completed tools must not be replayed');
      return { generations: [{ message, text: message.text }] };
    }
  }
  const entry = { bindTools: () => ({ invoke: async (messages: BaseMessage[]) => {
    entryInputs.push(messages);
    return new AIMessage({ content: '', tool_calls: [{
      id: `entry-${entryInputs.length}`, name: entryInputs.length === 1 ? 'plan_request' : 'continue',
      args: entryInputs.length === 1 ? { goal: objective } : {},
    }] });
  } }) } as unknown as AgentModels['act'];
  const registry = compileAgentRegistry({
    capabilities: [{ name: 'general', description: 'Collect evidence.', uses: ['evidence'],
      instructions: defineInstructionDocument({ content: 'Return the requested evidence.' }),
    }],
    toolkits: [{ name: 'evidence', description: 'Record evidence.', tools: [{ tool: tool(({ value }) => {
      toolRuns.push(value);
      return value;
    }, { name: 'record_evidence', description: 'Record one evidence item.', schema: z.object({ value: z.string() }) }) }] }],
  });
  const graph = createOrchestratorGraph({
    models: { act: entry, answer: entry, subagent: new Executor({}) },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: withScriptedDelegation({ invoke: async (input) => {
      supervisorInputs.push(input);
      if (input.mode === 'entry') return { name: 'update_plan', delegate: 0, args: { add: [
        { capability: 'general', objective }, { capability: 'general', objective: secondObjective },
      ] } };
      const [first, second] = input.workQueue.items.filter(item => item.status === 'pending');
      return second
        ? { name: 'update_plan', args: { complete: [first.id] }, delegate: second.id }
        : { name: 'update_plan', args: { complete: [first.id] }, reply: randomUUID() };
    } }),
  });
  const config = buildAgentRunnableConfig({ messages: [], threadId: randomUUID() }, { registry });
  return { graph, config, objective, delivery, toolRuns, entryInputs, supervisorInputs };
}

test('a boundary abort preserves returned delivery for the next fresh Entry continue without replay', async () => {
  const run = fixture();
  const controller = new AbortController();
  let boundaryCalls = 0;
  await assert.rejects(run.graph.invoke(buildOrchestratorRunInput([new HumanMessage(run.objective)]), {
    ...run.config,
    signal: controller.signal,
    configurable: { ...run.config.configurable, onDelegationComplete: async () => {
      boundaryCalls++;
      assert.equal(run.toolRuns.length, boundaryCalls);
      if (boundaryCalls === 2) controller.abort();
    } },
  }));
  const snapshot = await run.graph.getState(run.config);
  const interrupted = snapshot.values as OrchestratorStateType;
  assert.equal(controller.signal.aborted, true);
  assert.equal(boundaryCalls, 2);
  assert.equal(run.supervisorInputs.length, 2, 'no Supervisor call runs after the abort');
  assert.equal(interrupted.runIterationCount, 2);
  assert.ok(interrupted.workQueue);
  assert.deepEqual(interrupted.workQueue.items.map(task => task.status), ['completed', 'pending']);
  const executions = readCapabilityExecutions(interrupted.messages);
  assert.deepEqual(executions.map(execution => execution.result?.delivery?.text), run.delivery);
  assert.ok(executions.every(execution => execution.result?.status === 'returned'));
  assert.equal(readPendingInterrupt(snapshot), null);
  await run.graph.endRun(run.config);
  assert.deepEqual((await run.graph.getState(run.config)).tasks, []);

  const incoming = new HumanMessage({ id: randomUUID(), content: randomUUID() });
  const next = await run.graph.invoke(buildOrchestratorRunInput([incoming]), run.config);
  assert.equal(run.entryInputs.length, 2);
  assert.ok(run.entryInputs[1].some(message => message.id === incoming.id && message.text === incoming.text));
  assert.notEqual(next.runId, interrupted.runId);
  assert.equal(next.workQueueRunId, next.runId);
  assert.deepEqual(queryAgentMessages(next.messages).goals('all').select().messages.map(m => m.text), [run.objective]);
  assert.deepEqual(next.workQueue?.items, [{ ...interrupted.workQueue.items[1], status: 'completed' }]);
  assert.deepEqual(readCapabilityExecutions(next.messages), executions);
  assert.deepEqual(run.toolRuns, run.delivery);
  assert.equal(run.supervisorInputs.length, 3);
  const resumed = run.supervisorInputs[2];
  assert.equal(resumed.mode, 'boundary');
  assert.deepEqual(queryAgentMessages(resumed.messages).goals({ runId: resumed.runId }).select().messages, []);
  assert.deepEqual(resumed.workQueue.items, [interrupted.workQueue.items[1]]);
  assert.ok(resumed.messages.some(message => message.id === incoming.id));
  assert.equal(boundaryCalls, 2, 'the previous invocation hook does not leak into the new invocation');
});

for (const withHook of [false, true]) {
  test(`delegation completion ${withHook ? 'with a passive hook' : 'without a hook'} retains Supervisor checklist changes`, async () => {
    const run = fixture();
    let boundaryCalls = 0;
    const config = { ...run.config, configurable: { ...run.config.configurable,
      ...(withHook ? { onDelegationComplete: () => { boundaryCalls++; } } : {}),
    } };
    const result = await run.graph.invoke(buildOrchestratorRunInput([new HumanMessage(run.objective)]), config);
    assert.deepEqual(result.workQueue?.items.map(task => task.status), ['completed', 'completed']);
    assert.deepEqual(run.toolRuns, run.delivery);
    assert.equal(run.entryInputs.length, 1);
    assert.equal(run.supervisorInputs.length, 3);
    assert.equal(boundaryCalls, withHook ? 2 : 0);
    assert.deepEqual((await run.graph.getState(config)).next, []);
  });
}

test('a same-named Worker tool cannot mask the main delegation input usage', async () => {
  const receipt = (id: string) => new ToolMessage({ name: 'delegate_capability', tool_call_id: id, content: 'Done' });
  const messages = [
    setAgentMessageMetadata(receipt('main'), { runId: 'r', capabilityInitialInputTokens: 123 }),
    setAgentMessageMetadata(receipt('worker'), { runId: 'r', lane: 'evidence' }),
  ];
  const boundary = createDelegationBoundary(async (_state, _config, initial) => {
    assert.equal(initial, 123);
    return {};
  });
  await boundary({ runId: 'r', messages } as OrchestratorStateType);
});

test('delegation boundary checks cancellation before invoking and after awaiting its Host hook', async () => {
  const state = {} as OrchestratorStateType;
  const before = new AbortController();
  before.abort();
  let calls = 0;
  const delegationBoundary = createDelegationBoundary(async () => { throw new Error('aborted boundary cannot compact'); });
  await assert.rejects(delegationBoundary(state, { signal: before.signal,
    configurable: { onDelegationComplete: () => { calls++; } },
  }), { name: 'AbortError' });
  assert.equal(calls, 0);

  const after = new AbortController();
  await assert.rejects(delegationBoundary(state, { signal: after.signal,
    configurable: { onDelegationComplete: async () => {
      await Promise.resolve();
      calls++;
      after.abort();
    } },
  }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('the invocation hook is a validated Host callback, absent by default', () => {
  const registry = compileAgentRegistry({ capabilities: [], toolkits: [] });
  const callback = async () => {};
  const threadId = randomUUID();
  const config = buildAgentRunnableConfig({ threadId, messages: [], onDelegationComplete: callback }, { registry });
  assert.equal(getInvokeOptions(config).onDelegationComplete, callback);
  assert.equal(getInvokeOptions(buildAgentRunnableConfig({ threadId, messages: [] }, { registry })).onDelegationComplete, undefined);
  for (const malformed of [null, false, 'callback', [], {}]) {
    assert.throws(() => getInvokeOptions({ configurable: { onDelegationComplete: malformed } }));
  }
});

const call = (id: string, name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: '', tool_calls: [{ id, name, args }] });

class Scripted extends BaseChatModel {
  constructor(private readonly turns: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>, private readonly onBind?: (names: string[]) => void) { super({}); }
  _llmType() { return 'entry-once-fixture'; }
  bindTools(tools: Array<{ name: string }>) {
    this.onBind?.(tools.map(tool => tool.name));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    const turn = this.turns.shift();
    assert.ok(turn, 'unexpected model call');
    const message = typeof turn === 'function' ? turn(messages) : turn;
    return { generations: [{ message, text: message.text }] };
  }
}

function dispatchGraph(items: { capability: string; objective: string }[], subagent: Scripted, checkpoint = new MemorySaver()) {
  return createOrchestratorGraph({ checkpoint, models: {
    answer: new Scripted([call('entry', 'plan_request', { goal: 'Inspect.' })]),
    act: new Scripted([
      call('plan', 'update_plan', { add: items }),
      messages => new AIMessage({ content: '', tool_calls: items.map((item, i) => ({
        id: 'dispatch-' + i, name: 'delegate_capability', args: planWorkForFixture(messages, item),
      })) }),
    ]),
    subagent,
  } });
}

for (const node of ['capability', 'parallel'] as const) {
  test(`endRun drops only the unanswered delegation before ${node}`, async () => {
    const items = Array.from({ length: node === 'parallel' ? 2 : 1 }, () => ({
      capability: 'general', objective: randomUUID(),
    }));
    const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
      name: 'general', description: 'Inspect.', uses: [],
      instructions: defineInstructionDocument({ content: 'Inspect.' }),
    }] });
    const graph = dispatchGraph(items, new Scripted([]));
    const config = { configurable: { registry, thread_id: randomUUID() } };
    await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Inspect.')]), { ...config, interruptBefore: [node] });
    const paused = await graph.getState(config);
    assert.deepEqual(paused.next, [node]);
    assert.equal(paused.values.messages.at(-1).tool_calls.length, items.length);
    assert.equal(paused.values.workQueueRunId, paused.values.runId);
    assert.equal(paused.values.workQueue?.items.length, items.length);
    await graph.endRun(config);
    const ended = await graph.getState(config);
    assert.deepEqual(ended.next, []);
    assert.deepEqual(ended.tasks, []);
    assert.equal(ended.values.runPendingDelegation, null);
    assert.deepEqual(ended.values.messages, paused.values.messages.slice(0, -1));
    assert.deepEqual(ended.values.workQueue, paused.values.workQueue);
    assert.equal(ended.values.workQueueRunId, paused.values.workQueueRunId);
  });
}

function verificationProbe() {
  const calls: { run: number; thread: number }[] = [];
  const verify = tool((_, { state }: ToolRuntime<{ runModelCallCount: number; threadModelCallCount: number }>) => {
    calls.push({ run: state.runModelCallCount, thread: state.threadModelCallCount });
    return 'Verified.';
  }, { name: 'verify', description: 'Verify the evidence.', schema: z.object({}) });
  return { verify, calls };
}

for (const [route, count] of [['direct', 1], ['parallel', 2]] as const) {
  test(`Root executes a ${route} handoff without invoking the delegation tool again`, async () => {
    const items = Array.from({ length: count }, (_, i) => ({ capability: 'general', objective: `Inspect ${i}.` }));
    const { verify, calls } = verificationProbe();
    const registry = compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'Inspect.', uses: ['checks'],
        instructions: defineInstructionDocument({ content: 'Inspect.' }) }],
      toolkits: [{ name: 'checks', description: 'Checks.', tools: [{ tool: verify }] }],
    });
    const worker = (messages: BaseMessage[]) => ToolMessage.isInstance(messages.at(-1))
      ? new AIMessage('Verified.') : call('check', 'verify', {});
    const graph = dispatchGraph(items, new Scripted(Array(2 * count).fill(worker)));
    const config = { configurable: { registry, thread_id: randomUUID() } };
    // Observe only Root execution, after Supervisor has handed off the native request.
    await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Inspect.')]), {
      ...config, interruptBefore: ['capability'],
    });
    assert.deepEqual((await graph.getState(config)).next, items.map(() => 'capability'));
    const tools: (string | undefined)[] = [];
    const result = await graph.invoke(null, {
      ...config, interruptBefore: ['delegationBoundary'],
      callbacks: [{ handleToolStart(tool, _input, _id, _parent, _tags, _metadata, name) {
        tools.push(name ?? tool.name);
      } }],
    });
    assert.deepEqual(tools, items.map(() => 'verify'));
    assert.equal(calls.length, count);
    assert.equal(result.runIterationCount, count);
    assert.equal(result.runPendingDelegation, null);
    assert.deepEqual(readCapabilityExecutionPairs(result.messages).map(({ call, resultMessage }) =>
      [call.id, resultMessage.tool_call_id]), items.map((_, i) => [`dispatch-${i}`, `dispatch-${i}`]));
  });
}

test('ending a pending review gives the next delegation a fresh budget and preserves sibling delivery and private evidence', async () => {
  const items = ['north', 'east'].map(objective => ({ capability: 'general', objective }));
  const evidence = randomUUID();
  const { verify, calls } = verificationProbe();
  let reads = 0;
  const registry = compileAgentRegistry({
    capabilities: [{ name: 'general', description: 'Inspect.', uses: ['checks'],
      instructions: defineInstructionDocument({ content: 'Inspect.' }) }],
    toolkits: [{ name: 'checks', description: 'Checks.', tools: [
      { tool: verify },
      { tool: tool(() => { reads++; return evidence; }, {
        name: 'inspect', description: 'Inspect.', schema: z.object({}),
      }) },
      { tool: tool(() => assert.fail('stopped action executed'), {
        name: 'publish', description: 'Publish.', schema: z.object({}),
      }), review: { request: () => buildReviewSpec({ view: { kind: 'plain', body: 'Publish?' }, options: [
        { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
      ] }) } },
    ] }],
  });
  const config = { configurable: { thread_id: randomUUID(), registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' as const } } };
  const checkpoint = new MemorySaver();
  const worker = (messages: BaseMessage[]) => {
    if (ToolMessage.isInstance(messages.at(-1))) return call('proposal', 'publish', {});
    return messages.find(isDelegationBriefingMessage)!.text.includes(items[1].objective)
      ? call('lookup', 'inspect', {}) : new AIMessage('North delivery');
  };
  const graph = dispatchGraph(items, new Scripted([worker, worker, worker]), checkpoint);
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Inspect both.')]), config);
  const paused = await graph.getState(config);
  assert.ok(readPendingInterrupt(paused));
  for (const entry of ['invoke', 'stream'] as const) {
    const fresh = buildOrchestratorRunInput([new HumanMessage('Continue.')]);
    await assert.rejects(graph[entry](fresh, config), /pending review/i);
    const current = await graph.getState(config);
    assert.deepEqual(readPendingInterrupt(current), readPendingInterrupt(paused));
    assert.deepEqual(current.values.messages, paused.values.messages);
  }
  await graph.endRun(config);
  const ended = await graph.getState(config);
  assert.deepEqual(ended.tasks, []);
  assert.deepEqual(ended.next, []);
  assert.equal(ended.values.runPendingDelegation, null);
  assert.deepEqual(readCapabilityExecutions(ended.values.messages).map(r => r.result.delivery?.text), ['North delivery']);
  const next = await createOrchestratorGraph({ checkpoint, models: {
    answer: new Scripted([call('continue', 'continue', {})]),
    act: new Scripted([
      messages => call('new', 'delegate_capability', planWorkForFixture(messages, items[1])),
      new AIMessage('Done.'),
    ]),
    subagent: new Scripted([messages => {
      assert.deepEqual(messages.filter(ToolMessage.isInstance).map(m => m.text), [evidence]);
      return call('recheck', 'verify', {});
    }, new AIMessage('East delivery')]),
  } }).invoke(buildOrchestratorRunInput([new HumanMessage('Report on east.')]), config);
  assert.notEqual(next.runId, paused.values.runId);
  assert.deepEqual(readCapabilityExecutions(next.messages).map(r => r.result.delivery?.text), ['North delivery', 'East delivery']);
  assert.equal(reads, 1);
  assert.deepEqual(calls, [{ run: 1, thread: 3 }]);
});

for (const explicit of [true, false]) test(`delegate_once revises one checklist and continues with an ${explicit ? 'explicit' : 'implicit'} goal`, async () => {
  const draft = { capability: 'general', objective: 'Draft the report.' };
  const obsolete = { capability: 'general', objective: 'Publish the report.' };
  const proofread = { capability: 'general', objective: 'Proofread the report.' };
  const inspect = { capability: 'general', objective: 'Check the report’s branch.' };
  const workerOutputs = ['Report draft.', 'Current branch: fixture-main.', 'Proofread report.'];
  const evidence = (messages: BaseMessage[]) =>
    queryAgentMessages(messages).evidence(() => true).select().messages.map(m => m.text);
  const briefings: string[] = [];
  const observedTools: string[][] = [];
  const entry = new Scripted([
    call('entry-1', 'plan_request', { goal: 'Draft, publish and proofread.' }),
    call('entry-2', 'delegate_once', { objective: inspect.objective }),
    call('entry-3', 'continue', explicit ? { goal: proofread.objective } : {}),
  ]);
  const model = new Scripted([
    call('create', 'update_plan', { add: [draft, obsolete, proofread] }),
    messages => call('draft', 'delegate_capability', planWorkForFixture(messages, draft)),
    messages => call('finished-draft', 'update_plan', { complete: [planWorkForFixture(messages, draft).item] }),
    new AIMessage('Draft ready.'),
    messages => call('revise', 'update_plan', { remove: [planWorkForFixture(messages, obsolete).item], add: [inspect] }),
    messages => call('inspect', 'delegate_capability', planWorkForFixture(messages, inspect)),
    messages => call('finished-inspection', 'update_plan', { complete: [planWorkForFixture(messages, inspect).item] }),
    new AIMessage(workerOutputs[1]),
    messages => {
      const goals = queryAgentMessages(messages).goals('all').select().messages;
      assert.equal(goals.length, explicit ? 1 : 0);
      if (explicit) assert.ok(goals[0].text.includes(proofread.objective));
      assert.deepEqual(evidence(messages), workerOutputs.slice(0, 2));
      return call('proofread', 'delegate_capability', planWorkForFixture(messages, proofread));
    },
    messages => call('finished-proofreading', 'update_plan', { complete: [planWorkForFixture(messages, proofread).item] }),
    messages => {
      assert.deepEqual(evidence(messages), workerOutputs);
      return new AIMessage(workerOutputs[2]);
    },
  ], names => observedTools.push(names));
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: 'general', description: 'Carry out the current objective.', uses: [],
    instructions: defineInstructionDocument({ content: 'Carry out the current objective.' }),
  }] });
  const worker = new Scripted(workerOutputs.map(text => (messages: BaseMessage[]) => {
    briefings.push(messages.find(isDelegationBriefingMessage)!.text);
    return new AIMessage(text);
  }));
  const graph = createOrchestratorGraph({
    models: { act: model, answer: entry, subagent: worker },
    checkpoint: new MemorySaver(),
  });
  const config = buildAgentRunnableConfig({ messages: [], threadId: randomUUID() }, { registry });
  const turn = (message: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(message)]), config);
  const first = await turn('Please start the report.');
  assert.ok(first.workQueue);
  const initial = first.workQueue.items;
  assert.deepEqual(initial.map(item => item.status), ['completed', 'pending', 'pending']);
  const tools = ['capability_details', 'delegate_capability', 'list_work', 'update_plan'];
  assert.ok(observedTools.length > 0);
  for (const names of observedTools) assert.deepEqual([...names].sort(), tools);
  const second = await turn('Cancel publication. Check the branch now. Proofread later.');
  assert.ok(second.workQueue);
  const revised = second.workQueue.items;
  assert.deepEqual(revised.slice(0, 2).map(item => item.id), initial.slice(1).map(item => item.id));
  assert.deepEqual(revised.map(item => item.status), ['superseded', 'pending', 'completed']);
  assert.equal(queryAgentMessages(second.messages).goals('latest').select().messages[0].text, inspect.objective);
  assert.equal(second.messages.at(-1)?.text, workerOutputs[1]);
  const latest = explicit ? 'Continue proofreading the report.' : 'Continue.';
  const resumed = await turn(latest);
  assert.equal(briefings[2], materializeDelegation({ task: proofread.objective, briefing: '' }).text);
  assert.deepEqual(queryAgentMessages(resumed.messages).goals('all').select().messages.map(m => m.text),
    ['Draft, publish and proofread.', inspect.objective, ...(explicit ? [proofread.objective] : [])]);
  assert.deepEqual(resumed.workQueue?.items, [{ ...initial[2], status: 'completed' }]);
  const records = readCapabilityExecutions(resumed.messages);
  assert.deepEqual(records.map(record => record.result.delivery?.text), workerOutputs);
  assert.deepEqual(records.map(record => record.execution.workItemId), [initial[0].id, revised[2].id, initial[2].id]);
  assert.ok(observedTools.length >= 3);
  // The two completed items left the pending snapshot, but their reports are still in view.
  assert.deepEqual([...observedTools.at(-1)!].sort(), tools);
});

for (const decision of ['approve', 'reject', 'stop'] as const) {
  test(`Entry Once approval: ${decision} preserves truthful status and never repeats work`, async () => {
    let executions = 0;
    const { verify, calls } = verificationProbe();
    const registry = compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'Check the fixture.', uses: ['fixture'],
        instructions: defineInstructionDocument({ content: 'Check the fixture.' }) }],
      toolkits: [{ name: 'fixture', description: 'Reviewable test fixture.', tools: [{ tool: verify }, {
        tool: tool(() => { executions++; return 'Checked.'; },
          { name: 'check_fixture', description: 'Check the fixture.', schema: z.object({}) }),
        review: { request: () => buildReviewSpec({ view: { kind: 'plain', body: 'Check the fixture?' }, options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ] }) },
      }] }],
    });
    const objective = 'Check the fixture.';
    const phases: string[] = [];
    const approved = decision === 'approve';
    const act = new Scripted([
      call('add', 'update_plan', { add: [{ capability: 'general', objective }] }),
      messages => call('delegate', 'delegate_capability', planWorkForFixture(messages, { capability: 'general', objective })),
      messages => approved
        ? call('finish', 'update_plan', { complete: [planWorkForFixture(messages, { capability: 'general', objective }).item] })
        : new AIMessage('Skipped by request.'),
      new AIMessage('Checked.'),
    ]);
    const supervisor = createRunSupervisorAgent({ model: act });
    const wiring = {
      models: { act, answer: new Scripted([call('once', 'delegate_once', { objective })]),
        subagent: new Scripted([call('verify', 'check_fixture', {}), messages => {
          if (approved) return call('follow-up', 'verify', {});
          assert.equal(JSON.parse(messages.at(-1)!.text).source, 'human_reject');
          return new AIMessage('Review declined.');
        }, new AIMessage('Checked.')]) },
      checkpoint: new MemorySaver(),
      runSupervisorRunner: { invoke(input: RunSupervisorInput, config?: Parameters<typeof supervisor.invoke>[1]) {
        phases.push(input.mode);
        return supervisor.invoke(input, config);
      } },
    };
    const graph = createOrchestratorGraph(wiring);
    const config = { configurable: { thread_id: randomUUID(), registry,
      reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' as const } } };
    await graph.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]), config);
    const paused = await graph.getState(config);
    const pending = readPendingInterrupt(paused);
    assert.ok(pending);
    assert.ok(paused.values.workQueue);
    const [selected] = paused.values.workQueue.items;
    assert.equal(selected.id, paused.values.runPendingDelegation.item.id);
    assert.equal(selected.status, 'pending');
    assert.equal(executions, 0);
    if (decision === 'stop') {
      await graph.endRun(config);
      assert.equal(readPendingInterrupt(await graph.getState(config)), null);
      assert.equal(executions, 0);
      assert.deepEqual(phases, ['entry']);
      assert.deepEqual(calls, []);
      return;
    }
    const response = { decisions: [{ reviewId: 'tool-review:check_fixture:verify', selectedOptionId: decision }] };
    const command = buildReviewCommand(pending, { interruptId: pending.interruptId, value: response });
    const out = await createOrchestratorGraph(wiring).invoke(command, config);
    assert.equal(out.runReviewAnswers.length, 1);
    assert.equal(executions, approved ? 1 : 0);
    assert.deepEqual(calls, approved ? [{ run: 2, thread: 2 }] : []);
    assert.deepEqual(phases, ['entry', 'boundary']);
    assert.deepEqual(out.workQueue?.items, [{ ...selected, status: approved ? 'completed' : 'pending' }]);
    assert.equal(out.runPendingDelegation, null);
    const records = readCapabilityExecutions(out.messages);
    assert.equal(records.length, 1);
    assert.equal(records[0].execution.workItemId, paused.values.runPendingDelegation.item.id);
    assert.equal(records[0].result.delivery?.text, approved ? 'Checked.' : 'Review declined.');
    assert.equal(out.messages.at(-1)?.text, approved ? 'Checked.' : 'Skipped by request.');
  });
}

test('Root carries refusals to another work item and clears them on fresh input', async () => {
  const items = ['Draft', 'Publish'].map(objective => ({ capability: 'general', objective }));
  const registry = compileAgentRegistry({
    capabilities: [{ name: 'general', description: 'Prepare a report.', uses: ['desk'],
      instructions: defineInstructionDocument({ content: 'Prepare a report.' }) }],
    toolkits: [{ name: 'desk', description: 'Desk tools.', tools: [{
      tool: tool(() => assert.fail('declined write ran'), {
        name: 'publish', description: 'Publish.', schema: z.object({ file: z.string() }),
      }),
      review: ReviewPolicies.required(),
    }] }],
  });
  const config = { configurable: { thread_id: randomUUID(), registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' as const } } };
  const propose = (id: string) => call(id, 'publish', { file: 'report.txt' });
  const checkpoint = new MemorySaver();
  const models = {
    answer: new Scripted([call('start', 'plan_request', { goal: 'Prepare a report.' }), call('next', 'continue', {})]),
    act: new Scripted([
      call('add', 'update_plan', { add: items }),
      messages => call('first', 'delegate_capability', planWorkForFixture(messages, items[0])),
      messages => call('another', 'delegate_capability', planWorkForFixture(messages, items[1])),
      new AIMessage('Publication skipped.'),
      messages => call('retry', 'delegate_capability', planWorkForFixture(messages, items[1])),
    ]),
    subagent: new Scripted([
      propose('proposal'), new AIMessage('Draft only.'),
      propose('new-id'), messages => {
        const receipt = messages.at(-1)!;
        assert.ok(ToolMessage.isInstance(receipt));
        assert.equal(receipt.tool_call_id, 'new-id');
        assert.equal(JSON.parse(receipt.text).source, 'previously_declined');
        return new AIMessage('No publication.');
      },
      propose('fresh-id'),
    ]),
  };
  const graph = createOrchestratorGraph({ checkpoint, models });
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Prepare a report.')]), config);
  const pending = readPendingInterrupt(await graph.getState(config))!;
  const restored = createOrchestratorGraph({ checkpoint, models });
  const out = await restored.invoke(buildReviewCommand(pending, {
    interruptId: pending.interruptId,
    value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'reject' }] },
  }), config);
  assert.equal(out.runRejectedActionKeys.length, 1);
  assert.deepEqual(readCapabilityExecutions(out.messages).map(record => record.result.delivery?.text),
    ['Draft only.', 'No publication.']);
  await restored.invoke(buildOrchestratorRunInput([new HumanMessage('Please publish the report now.')]), config);
  const fresh = await restored.getState(config);
  assert.deepEqual(fresh.values.runRejectedActionKeys, []);
  assert.notEqual(fresh.values.runId, out.runId);
  assert.equal(readPendingInterrupt(fresh)?.payload.reviews[0].id, 'tool-review:publish:fresh-id');
  await restored.endRun(config);
});

for (const change of ['mode', 'workdir', 'reuseAutoAuthorizations'] as const) {
  test(`a ${change} change invalidates stale approvals in a mixed batch without terminating the Run`, async () => {
    const changedDirectory = change === 'workdir';
    const delivery = changedDirectory ? 'No files published.' : 'Report published.';
    const writes: string[] = [];
    const registry = compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'Publish.', uses: ['desk'],
        instructions: defineInstructionDocument({ content: 'Publish.' }) }],
      toolkits: [{ name: 'desk', description: 'Desk tools.', tools: [{
        tool: tool(({ file }) => { writes.push(file); return file; }, {
          name: 'publish', description: 'Publish.', schema: z.object({ file: z.string() }),
        }),
        review: ReviewPolicies.required({
          authorization: 'exact',
          canAutoApprove: ({ input, workdir }) => (input as { file: string }).file === 'draft' && workdir === '/work',
        }),
      }] }],
    });
    const threadId = randomUUID();
    const config = (resume: boolean) => ({
      context: { workdir: resume && changedDirectory ? '/other' : '/work' },
      configurable: { thread_id: threadId, registry,
        reviewCapabilities: { humanReview: true, sessionAuthorization: true },
        globalReviewPolicy: change === 'reuseAutoAuthorizations'
          ? { mode: 'custom', reuseAutoAuthorizations: !resume, resolve: () => ({ type: 'require_authorization' }) }
          : { mode: resume && change === 'mode' ? 'require_authorization' : 'auto_authorization' },
      },
    });
    const records = change === 'reuseAutoAuthorizations' ? [buildToolAuthorizationRecord({
      toolName: 'publish', matcher: exactAuthorization({ file: 'draft' }), source: 'auto_review',
    })] : [];
    const item = { capability: 'general', objective: 'Publish.' };
    const wiring = { checkpoint: new MemorySaver(), models: {
      answer: new Scripted([call('entry', 'plan_request', { goal: item.objective })]),
      act: new Scripted([
        call('plan', 'update_plan', { add: [item] }),
        messages => call('dispatch', 'delegate_capability', planWorkForFixture(messages, item)),
        new AIMessage(delivery),
      ]),
      decision: {
        withStructuredOutput: () => ({ invoke: async () => ({ riskScore: 10, reason: 'Review.' }) }),
      } as unknown as AgentModels['act'],
      subagent: new Scripted([
        new AIMessage({ content: '', tool_calls: [
          { id: 'auto', name: 'publish', args: { file: 'draft' } },
          { id: 'manual', name: 'publish', args: { file: 'report' } },
        ] }),
        messages => {
          const results = messages.filter(ToolMessage.isInstance);
          for (const id of changedDirectory ? ['auto', 'manual'] : ['auto']) {
            const blocked = results.find(message => message.tool_call_id === id);
            assert.equal(blocked?.status, 'error');
            assert.equal(JSON.parse(blocked.text).source, 'policy_block');
          }
          if (!changedDirectory) assert.equal(results.find(message => message.tool_call_id === 'manual')?.text, 'report');
          return new AIMessage(delivery);
        },
      ]),
    } };
    const graph = createOrchestratorGraph(wiring);
    await graph.invoke({
      ...buildOrchestratorRunInput([new HumanMessage(item.objective)]),
      sessionToolAuthorizations: { generation: registry.authorizationGeneration, records },
    }, config(false));
    const pending = readPendingInterrupt(await graph.getState(config(false)))!;
    assert.deepEqual(pending.payload.reviews.map(review => review.id), ['tool-review:publish:manual']);
    assert.deepEqual(writes, []);
    const out = await createOrchestratorGraph(wiring).invoke(buildReviewCommand(pending, {
      interruptId: pending.interruptId,
      value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'approve' }] },
    }), config(true));
    assert.deepEqual(writes, changedDirectory ? [] : ['report']);
    assert.equal(readCapabilityExecutions(out.messages)[0].result.delivery?.text, delivery);
    assert.equal(out.messages.at(-1)?.text, delivery);
  });
}

for (const change of ['full_access', 'unbound', 'session_authorization'] as const) {
  test(`a ${change} change cannot bypass a pending review after rebuilding Root`, async () => {
    let writes = 0;
    const publish = tool(() => { writes++; return 'published'; }, {
      name: 'publish', description: 'Publish.', schema: z.object({}),
    });
    const registry = (reviewed: boolean) => compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'Publish.', uses: ['desk'],
        instructions: defineInstructionDocument({ content: 'Publish.' }) }],
      toolkits: [{ name: 'desk', description: 'Desk tools.', tools: [{
        tool: publish, ...(reviewed && { review: ReviewPolicies.required() }),
      }] }],
    });
    const config = { configurable: { thread_id: randomUUID(), registry: registry(true),
      reviewCapabilities: { humanReview: true, sessionAuthorization: true },
      globalReviewPolicy: { mode: 'require_authorization' } } };
    const checkpoint = new MemorySaver();
    const items = [{ capability: 'general', objective: 'Publish.' }];
    const graph = dispatchGraph(items, new Scripted([call('proposal', 'publish', {})]), checkpoint);
    await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Publish.')]), config);
    const pending = readPendingInterrupt(await graph.getState(config))!;
    const command = buildReviewCommand(pending, {
      interruptId: pending.interruptId,
      value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'reject' }] },
    });
    const rebuilt = dispatchGraph(items, new Scripted([]), checkpoint);
    await assert.rejects(rebuilt.invoke(command, { configurable: {
      ...config.configurable,
      ...(change === 'full_access' && { globalReviewPolicy: { mode: 'full_access' } }),
      ...(change === 'unbound' && { registry: registry(false) }),
      ...(change === 'session_authorization' && { reviewCapabilities: { humanReview: true, sessionAuthorization: false } }),
    } }), /Tool review settings changed/);
    assert.equal(writes, 0);
    assert.deepEqual((await rebuilt.getState(config)).values.sessionToolAuthorizations.records, []);
  });
}
