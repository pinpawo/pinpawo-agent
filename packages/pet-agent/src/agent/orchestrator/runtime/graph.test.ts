import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import type { AgentModels } from '../../../types/agent';
import { defineInstructionDocument } from '../../../types/capability';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { createRunSupervisorAgent } from '../runSupervisor/agent';
import { buildAgentRunnableConfig } from '../../runAgent';
import { readCapabilityExecutions } from '../executionMessages';
import { readPendingInterrupt, settleAbortedRun } from '../interrupt';
import { compileAgentRegistry } from '../registry';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { withScriptedDelegation } from '../runSupervisor/testing';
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
      if (input.mode === 'entry') return { name: 'submit_work', args: { source: 'plan', tasks: [
        { capability: 'general', objective }, { capability: 'general', objective: secondObjective },
      ] } };
      return { name: 'review_current', args: { completed: true, reason: randomUUID(),
        ...(input.state.plan[0].status === 'completed' ? { reply: randomUUID() } : {}),
      } };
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
  const interrupted = (await run.graph.getState(run.config)).values as OrchestratorStateType;
  assert.equal(controller.signal.aborted, true);
  assert.equal(boundaryCalls, 2);
  assert.equal(run.supervisorInputs.length, 2, 'no Supervisor call runs after the abort');
  assert.equal(interrupted.runIterationCount, 2);
  assert.deepEqual(interrupted.runSupervisorState.plan.map(task => task.status), ['completed', 'pending']);
  const executions = readCapabilityExecutions(interrupted.messages);
  assert.deepEqual(executions.map(execution => execution.result?.delivery?.text), run.delivery);
  assert.ok(executions.every(execution => execution.result?.status === 'returned'));
  assert.equal(await settleAbortedRun({ getState: () => run.graph.getState(run.config) }), null);

  const incoming = new HumanMessage({ id: randomUUID(), content: randomUUID() });
  const next = await run.graph.invoke(buildOrchestratorRunInput([incoming]), run.config);
  assert.equal(run.entryInputs.length, 2);
  assert.ok(run.entryInputs[1].some(message => message.id === incoming.id && message.text === incoming.text));
  assert.notEqual(next.runId, interrupted.runId);
  assert.equal(next.runSupervisorState.runId, next.runId);
  assert.equal(next.runSupervisorState.goal, interrupted.runSupervisorState.goal);
  assert.deepEqual(next.runSupervisorState.plan.map(task => task.id), interrupted.runSupervisorState.plan.map(task => task.id));
  assert.deepEqual(next.runSupervisorState.plan.map(task => task.status), ['completed', 'completed']);
  assert.deepEqual(readCapabilityExecutions(next.messages), executions);
  assert.deepEqual(run.toolRuns, run.delivery);
  assert.equal(run.supervisorInputs.length, 3);
  const resumed = run.supervisorInputs[2];
  assert.equal(resumed.mode, 'boundary');
  assert.equal(resumed.userRequest, incoming.text);
  assert.ok(resumed.messages.some(message => message.id === incoming.id));
  assert.equal(boundaryCalls, 2, 'the previous invocation hook does not leak into the new invocation');
});

for (const withHook of [false, true]) {
  test(`delegation completion ${withHook ? 'with a passive hook' : 'without a hook'} retains normal Supervisor acceptance`, async () => {
    const run = fixture();
    let boundaryCalls = 0;
    const config = { ...run.config, configurable: { ...run.config.configurable,
      ...(withHook ? { onDelegationComplete: () => { boundaryCalls++; } } : {}),
    } };
    const result = await run.graph.invoke(buildOrchestratorRunInput([new HumanMessage(run.objective)]), config);
    assert.deepEqual(result.runSupervisorState.plan.map(task => task.status), ['completed', 'completed']);
    assert.deepEqual(run.toolRuns, run.delivery);
    assert.equal(run.entryInputs.length, 1);
    assert.equal(run.supervisorInputs.length, 3);
    assert.equal(boundaryCalls, withHook ? 2 : 0);
    assert.deepEqual((await run.graph.getState(config)).next, []);
  });
}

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
  constructor(private readonly turns: AIMessage[], private readonly onBind?: (names: string[]) => void) { super({}); }
  _llmType() { return 'entry-once-fixture'; }
  bindTools(tools: Array<{ name: string }>) {
    this.onBind?.(tools.map(tool => tool.name));
    return this;
  }
  async _generate() {
    const message = this.turns.shift();
    assert.ok(message, 'unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

test('Entry delegates one independent lookup and resumes the same parked plan item', async () => {
  const inspection = 'Check the currently checked-out branch.';
  const entries = [
    ['plan_request', { goal: 'Prepare and proofread the report.' }],
    ['delegate_once', { objective: inspection }],
    ['continue', {}],
  ] as const;
  const workerOutputs = ['Report draft.', 'Current branch: fixture-main.', 'Proofread report.'];
  const observedTools: string[][] = [];
  const oncePhases: string[] = [];
  const entry = { bindTools: (tools: Array<{ name: string }>) => {
    assert.deepEqual(tools.map(tool => tool.name), ['plan_request', 'continue', 'delegate_once']);
    return { invoke: async () => {
      const turn = entries[entryIndex];
      assert.ok(turn);
      return call(`entry-${entryIndex++}`, turn[0], turn[1]);
    } };
  } } as unknown as AgentModels['act'];
  let entryIndex = 0;
  const tasks = [{ capability: 'general', objective: inspection }];
  const model = new Scripted([
    call('replace-parked', 'submit_work', { source: 'plan', tasks }),
    call('adjust-parked', 'adjust_plan', { tasks, currentTask: 'replace', reason: 'Inspect the branch.' }),
    call('once-submit', 'submit_work', { source: 'independent', capability: 'general', objective: inspection }),
    call('once-delegate', 'delegate_capability', {}),
    call('review-parked', 'review_current', { completed: false, reason: 'Proofreading is still pending.' }),
    call('dispatch-parked', 'delegate_capability', {}),
    new AIMessage(workerOutputs[1]),
  ], names => observedTools.push(names));
  const once = createRunSupervisorAgent({ model });
  const plan = withScriptedDelegation({ invoke: async input => {
    if (input.mode === 'entry') return { name: 'submit_work', args: { source: 'plan', tasks: [
      { capability: 'general', objective: 'Draft the report.' },
      { capability: 'general', objective: 'Proofread the report.' },
    ] } };
    if (input.state.plan[0].status === 'pending') {
      return { name: 'review_current', args: { completed: true, reason: 'Draft returned.', reply: 'Draft ready; proofreading is next.' } };
    }
    if (input.state.runId === input.runId && !readCapabilityExecutions(input.messages)
      .some(record => record.execution.workItemId === input.state.plan[1].id && record.result?.status === 'returned')) {
      return { name: 'review_current', args: { reason: 'Proceed with the saved proofreading item.' } };
    }
    return { name: 'review_current', args: { completed: true, reason: 'Proofreading returned.', reply: 'Proofreading complete.' } };
  } });
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: 'general', description: 'Carry out the current objective.', uses: [],
    instructions: defineInstructionDocument({ content: 'Carry out the current objective.' }),
  }] });
  const graph = createOrchestratorGraph({
    models: { act: model, answer: entry, subagent: new Scripted(workerOutputs.map(text => new AIMessage(text))) },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (input, config) => {
      if (input.work === 'plan') return plan.invoke(input, config);
      oncePhases.push(input.mode);
      assert.equal(input.userRequest, inspection);
      return once.invoke(input, config);
    } },
  });
  const config = buildAgentRunnableConfig({ messages: [], threadId: randomUUID() }, { registry });
  const turn = (message: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(message)]), config);
  const first = await turn('Please start the report.');
  assert.deepEqual(first.runSupervisorState.plan.map(item => item.status), ['completed', 'pending']);
  const parkedPlan = structuredClone(first.runSupervisorState);
  const second = await turn('First check the current branch. Continue the report later.');
  assert.equal(second.runEntryWork, 'once');
  assert.deepEqual(oncePhases, ['entry', 'boundary']);
  assert.ok(observedTools.length >= 2);
  for (const tools of observedTools) {
    assert.deepEqual(tools.sort(), ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work']);
  }
  assert.deepEqual(second.messages.filter(ToolMessage.isInstance).filter(message => message.status === 'error')
    .map(message => message.tool_call_id), ['replace-parked', 'adjust-parked', 'review-parked', 'dispatch-parked']);
  assert.deepEqual(second.runSupervisorState, parkedPlan);
  assert.equal(second.messages.at(-1)?.text, workerOutputs[1]);
  const resumed = await turn('Continue proofreading the report.');
  assert.equal(resumed.runEntryWork, 'plan');
  assert.deepEqual(resumed.runSupervisorState.plan.map(item => item.id), parkedPlan.plan.map(item => item.id));
  assert.deepEqual(resumed.runSupervisorState.plan.map(item => item.status), ['completed', 'completed']);
  const records = readCapabilityExecutions(resumed.messages);
  assert.deepEqual(records.map(record => record.result?.delivery?.text), workerOutputs);
  assert.deepEqual(records.map(record => record.execution.independent === true), [false, true, false]);
  assert.equal(records[2].execution.workItemId, parkedPlan.plan[1].id);
});

for (const decision of ['approve', 'reject', 'cancel'] as const) {
  test(`Entry Once approval: ${decision} preserves truthful status and never repeats work`, async () => {
    let executions = 0;
    const registry = compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'Check the fixture.', uses: ['fixture'],
        instructions: defineInstructionDocument({ content: 'Check the fixture.' }) }],
      toolkits: [{ name: 'fixture', description: 'Reviewable test fixture.', tools: [{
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
    const act = new Scripted([
      call('submit', 'submit_work', { source: 'independent', capability: 'general', objective }),
      call('delegate', 'delegate_capability', {}),
      new AIMessage('Checked.'),
    ]);
    const supervisor = createRunSupervisorAgent({ model: act });
    const wiring = {
      models: { act, answer: new Scripted([call('once', 'delegate_once', { objective })]),
        subagent: new Scripted([call('verify', 'check_fixture', {}), new AIMessage('Checked.')]) },
      checkpoint: new MemorySaver(),
      runSupervisorRunner: { invoke(input: RunSupervisorInput, config?: Parameters<typeof supervisor.invoke>[1]) {
        phases.push(`${input.mode}/${input.work}`);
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
    assert.equal(paused.values.runEntryWork, 'once');
    assert.equal(executions, 0);
    const response = decision === 'cancel' ? { action: 'cancel' }
      : { decisions: [{ reviewId: 'tool-review:check_fixture:verify', selectedOptionId: decision }] };
    const out = await createOrchestratorGraph(wiring).invoke(new Command({
      resume: { [pending.interruptId]: response },
    }), config);
    const approved = decision === 'approve';
    assert.equal(executions, approved ? 1 : 0);
    assert.deepEqual(phases, approved ? ['entry/once', 'boundary/once'] : ['entry/once']);
    assert.deepEqual(out.runSupervisorState.plan, []);
    assert.equal(out.runPendingDelegation, null);
    const records = readCapabilityExecutions(out.messages);
    assert.equal(records.length, 1);
    assert.equal(records[0].execution.workItemId, paused.values.runPendingDelegation.item.id);
    if (!approved) {
      assert.equal(records[0].result?.reviewDecision, decision);
      assert.match(out.messages.at(-1)?.text ?? '', /操作未执行，本轮已结束/);
      assert.doesNotMatch(out.messages.at(-1)?.text ?? '', /计划已保留|继续/);
    }
  });
}
