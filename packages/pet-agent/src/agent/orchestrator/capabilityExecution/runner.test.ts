import { readFixtureDelivery, createDeliveryResult, withDeliveryCalls } from '../../../testing/capabilityDelivery';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { FakeToolCallingModel } from 'langchain';
import { entrypoint, getConfig, StateSchema } from '@langchain/langgraph';
import type { Deliverable } from '@pinpawo/agent-contracts';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';
import type { AgentModels } from '../../../types/agent';
import { defineInstructionDocument, type CapabilityLifecycle } from '../../../types/capability';
import { defineToolkit, type AgentToolkit } from '../../../types/toolkit';
import type { SubagentRunInput, SubagentRuntimeContext } from '../../../types/subagent';
import { getAgentMessageDelegationScope, queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import { isDelegationBriefingMessage } from '../delegation/briefing';

import { compileAgentRegistry } from '../registry';
import { exactAuthorization } from '../../../autoReview/reviewAuthorizations';
import { createCapabilityExecutor, type CapabilityExecutionContext, type CapabilityExecutionInput } from './index';
import { createAgentTestSession } from '../../../testing/agentTestSession';

const models = { act: { invoke: () => { throw new Error('Unexpected model call'); } } } as unknown as AgentModels;

function input(id = 'd1', toolkits: AgentToolkit[] = [], lifecycle?: CapabilityLifecycle): CapabilityExecutionInput {
  const registry = compileAgentRegistry({
    toolkits,
    capabilities: [{
      name: 'general', description: 'Execute a task.', uses: toolkits.map(({ name }) => name),
      instructions: defineInstructionDocument({ content: 'Execute the delegated task.' }), lifecycle,
    }],
  });
  return {
    capability: registry.capabilities[0],
    delegation: {
      id, runId: 'r1',
      userRequest: 'Prepare two documents.', task: `Prepare ${id}`, briefing: 'Execute the planned work and return evidence.',
    },
    history: [new HumanMessage({ id: 'user', content: 'Prepare two documents.' })],
  };
}

function hostContext(): CapabilityExecutionContext {
  return {
    review: { authorizations: [] },
    runnableConfig: { configurable: { thread_id: 'thread1' }, context: { workdir: '/workspace' } },
  };
}

function executeInTestSession(
  execute: ReturnType<typeof createCapabilityExecutor>,
  request: CapabilityExecutionInput,
  context = hostContext(),
) {
  const { checkpoint, threadId } = createAgentTestSession('thread1');
  const workflow = entrypoint({ name: 'capabilityExecutorTest', checkpointer: checkpoint }, async (_start: true) =>
    execute(request, { ...context, runnableConfig: getConfig() }));
  return workflow.invoke(true, {
    ...context.runnableConfig,
    configurable: { ...context.runnableConfig?.configurable, thread_id: threadId },
  });
}

function messageScope(request: CapabilityExecutionInput) {
  return {
    lane: `capability:${request.capability.capability.name}` as const,
    delegationId: request.delegation.id,
    runId: request.delegation.runId,
  };
}

function deliver(run: SubagentRunInput, text = 'Delivered') {
  const message = new AIMessage({ id: `result:${run.runtimeContext?.executionScope?.delegationId}`, content: text });
  const messages = [...run.messages, message];
  return { state: { messages }, messages, output: message.text };
}

function staticToolkit(): AgentToolkit {
  return defineToolkit({
    name: 'static', description: 'Static toolkit.',
    tools: [{ tool: tool(() => 'ok', { name: 'check', description: 'Check.', schema: z.object({}) }) }],
  });
}

function resultToolkit(name: string, getResult: AgentToolkit['getResult'], stateSchema?: AgentToolkit['stateSchema']): AgentToolkit {
  return defineToolkit({ name, description: 'Project execution results.', tools: [],
    instructions: 'Report the collected results.', getResult, stateSchema });
}

test('executor uses main history and briefing without replaying child transcripts', async () => {
  const request = input();
  const own = setAgentMessageMetadata(new AIMessage({ id: 'own', content: 'Earlier attempt' }), messageScope(request));
  const foreign = setAgentMessageMetadata(new AIMessage({ id: 'foreign', content: 'Other private work' }), {
    ...messageScope(request), delegationId: 'd2',
  });
  const messages = Object.freeze([...request.history, own, foreign]);
  const before = messages.map((message) => message.toDict());
  const config = { configurable: { thread_id: 'thread1' }, signal: new AbortController().signal };
  const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
    assert.strictEqual(run.runnableConfig, config);
    assert.strictEqual(run.signal, config.signal);
    assert.deepEqual(run.messages.filter((message) => !isDelegationBriefingMessage(message)).map(({ id }) => id), ['user']);
    assert.equal(run.messages.filter(isDelegationBriefingMessage).length, 1);
    assert.equal(run.runtimeContext?.executionScope?.delegationId, 'd1');
    return deliver(run);
  } });
  const result = await execute({ ...request, history: messages }, { ...hostContext(), runnableConfig: config });
  assert.equal(result.status, 'returned');
  assert.equal(result.delivery?.scope.delegationId, 'd1');
  assert.equal(result.delivery?.text, 'Delivered');
  assert.deepEqual(messages.map((message) => message.toDict()), before);
});

test('executor returns explicit output without copying subagent messages', async () => {
  const execute = createCapabilityExecutor({ models, runSubagent: async (run) => ({
    state: { messages: run.messages }, messages: run.messages, output: 'Final output independent of private history.',
  }) });
  const first = await execute(input(), hostContext());
  const second = await execute(input(), hostContext());
  assert.equal(first.status, 'returned');
  assert.equal(first.delivery?.text, 'Final output independent of private history.');
  assert.notEqual(first.delivery?.id, second.delivery?.id);
});

for (const reviewDecision of [undefined, 'reject', 'cancel'] as const) {
  test(`executor reads Toolkit results without scanning historical or current tool artifacts (${reviewDecision ?? 'returned'})`, async () => {
    const previous = new ToolMessage({ id: 'previous-result', name: 'prior_tool', tool_call_id: 'prior-call',
      content: 'Earlier file', artifact: { deliverables: [{ uri: 'artifact://old/report.txt' }] } });
    const toolkit = resultToolkit('reports', state => ({ deliverables: state.publishedReports as Deliverable[] }));
    const base = input('d1', [toolkit]);
    const request = { ...base, history: [...base.history, new AIMessage({ id: 'prior-invocation', content: '',
      tool_calls: [{ id: 'prior-call', name: 'prior_tool', args: {} }] }), previous] };
    const refs = [{ uri: 'artifact://current/report.txt', title: 'Report' }];
    const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
      const messages = [...run.messages,
        new ToolMessage({ id: 'published', name: 'publish_artifact', tool_call_id: 'publish', content: 'File published',
          artifact: { deliverables: [{ uri: 'artifact://ignored/tool-artifact.txt' }] } }),
        new ToolMessage({ id: 'other', name: 'another_tool', tool_call_id: 'another', content: 'Other tool data',
          artifact: { deliverables: null } }),
        new AIMessage({ content: 'An ordinary link https://example.com/ignored' })];
      return { state: { messages, publishedReports: refs, deliverables: null }, messages, output: 'Finished',
        ...(reviewDecision ? { reviewDecision } : {}) };
    } });
    const result = await execute(request, hostContext());
    assert.deepEqual(result.deliverables, refs);
    assert.equal(result.reviewDecision, reviewDecision);
    assert.equal(result.status, reviewDecision ? 'missing_deliverable' : 'returned');
  });
}

test('executor ignores state deliverables without a Toolkit result getter', async () => {
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    const message = new ToolMessage({ name: 'another_tool', tool_call_id: 'result', content: 'https://example.com/report',
      artifact: { deliverables: [{ uri: 'artifact://ignored/report.txt' }] } });
    const messages = [...run.messages, message];
    return { state: { messages, deliverables: 'Unclaimed invalid state' }, messages, output: 'Finished' };
  } });
  for (const toolkits of [[], [staticToolkit()]]) {
    const result = await execute(input('d1', toolkits), hostContext());
    assert.deepEqual(result.deliverables, []);
  }
});

test('executor projects selected Toolkit private fields in uses order before finalize and keeps the first URI value', async () => {
  const reports = [{ uri: 'artifact://first/report' }, { uri: 'artifact://shared/report', title: 'First title' }];
  const links = [{ uri: reports[0].uri, title: 'Later title' }, { uri: reports[1].uri, title: 'Replacement title' },
    { uri: 'artifact://second/report', title: 'Second report' }];
  const calls: string[] = [];
  const first = resultToolkit('reports', state => {
    calls.push('reports');
    return { deliverables: state.reportReceipts as Deliverable[] };
  }, new StateSchema({ reportReceipts: stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never }));
  const second = resultToolkit('links', state => {
    calls.push('links');
    return { deliverables: state.savedLinks as Deliverable[] };
  }, new StateSchema({ savedLinks: stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never }));
  const unselected = resultToolkit('unused', () => { throw new Error('An unused Toolkit must not project results'); });
  const request = input('d1', [first, second], { finalize: result => {
    calls.push('finalize');
    assert.equal(result.output, 'Delivered');
    return { output: 'Final wording' };
  } });
  const registry = compileAgentRegistry({ toolkits: [unselected, second, first], capabilities: [request.capability.capability] });
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    assert.deepEqual(Object.keys(run.stateSchema!.fields), ['reportReceipts', 'savedLinks']);
    return { ...deliver(run), state: { reportReceipts: reports, savedLinks: links } };
  } });
  const result = await execute({ ...request, capability: registry.capabilities[0] }, hostContext());
  assert.deepEqual(calls, ['reports', 'links', 'finalize']);
  assert.deepEqual(result.deliverables, [...reports, links[2]]);
  assert.equal(result.delivery?.text, 'Final wording');
});

test('an explicit empty Toolkit result contributes no deliverables', async () => {
  const toolkit = resultToolkit('empty', () => ({ deliverables: [] }));
  const execute = createCapabilityExecutor({ models, runSubagent: async run => deliver(run) });
  assert.deepEqual((await execute(input('d1', [toolkit]), hostContext())).deliverables, []);
});

test('executor rejects malformed Toolkit results with the owning Toolkit name', async () => {
  for (const value of [undefined, null, [], {}, { deliverables: undefined }, { deliverables: null },
    { deliverables: 'artifact://report.txt' }, { deliverables: [{ uri: 'relative/path' }] },
    { deliverables: [{ uri: 1 }] }, { deliverables: [], extra: true }, Promise.resolve({ deliverables: [] })]) {
    const toolkit = resultToolkit('invalid_result', () => value as never);
    const execute = createCapabilityExecutor({ models, runSubagent: async run => deliver(run) });
    await assert.rejects(execute(input('d1', [toolkit]), hostContext()), error => error instanceof Error
      && error.message.includes('Toolkit "invalid_result"') && error.cause instanceof Error);
  }
});

test('a Toolkit getter failure stops collection and finalize without replacing the error', async () => {
  for (const failure of [new Error('Result projection failed'), new DOMException('Aborted', 'AbortError')]) {
    let continued = false;
    const toolkit = resultToolkit('failed', () => { throw failure; });
    const next = resultToolkit('next', () => { continued = true; return { deliverables: [] }; });
    const execute = createCapabilityExecutor({ models, runSubagent: async run => deliver(run) });
    await assert.rejects(execute(input('d1', [toolkit, next], { finalize: () => { continued = true; } }), hostContext()),
      error => error === failure);
    assert.equal(continued, false);
  }
});

for (const cancellation of ['before_collection', 'during_getter', 'during_finalize'] as const) {
  test(`executor preserves cancellation ${cancellation} without continuing result delivery`, async () => {
    const controller = new AbortController();
    const reason = new Error('Cancelled');
    const calls: string[] = [];
    const toolkit = resultToolkit('results', () => {
      calls.push('getter');
      if (cancellation === 'during_getter') controller.abort(reason);
      return { deliverables: [{ uri: 'artifact://report' }] };
    });
    const next = resultToolkit('next', () => { calls.push('next'); return { deliverables: [] }; });
    const execute = createCapabilityExecutor({ models, runSubagent: async run => {
      if (cancellation === 'before_collection') controller.abort(reason);
      return deliver(run);
    } });
    const request = input('d1', [toolkit, next], { finalize: async () => {
      calls.push('finalize');
      await Promise.resolve();
      controller.abort(reason);
      return { output: 'Too late' };
    } });
    await assert.rejects(execute(request, { ...hostContext(), runnableConfig: { signal: controller.signal } }), error => error === reason);
    assert.deepEqual(calls, cancellation === 'before_collection' ? []
      : cancellation === 'during_getter' ? ['getter'] : ['getter', 'next', 'finalize']);
  });
}

for (const output of [null, '', '  ']) {
  test(`finalize can clear a delivery (${JSON.stringify(output)}) without changing child execution`, async () => {
    const result = await createCapabilityExecutor({ models, runSubagent: async (run) => deliver(run) })(
      input('d1', [], { finalize: () => ({ output }) }), hostContext(),
    );
    assert.equal(result.status, 'missing_deliverable');
    assert.equal(result.delivery, null);
  });
}

test('finalize can replace delivery with read-only history and execution scope', async () => {
  const toolkit = staticToolkit();
  const request = input('d1', [toolkit], { finalize: (result, context) => {
    assert.strictEqual(context.models, models);
    assert.equal(context.threadId, 'thread1');
    assert.equal(context.runId, 'r1');
    assert.equal(context.capabilityId, 'general');
    assert.equal(context.delegationId, 'd1');
    assert.ok(context.messages.some(message => message.id === 'user'));
    assert.equal(result.output, 'Delivered');
    assert.equal(result.messages.at(-1)?.text, 'Delivered');
    return { output: 'Finalized delivery' };
  } });
  const result = await createCapabilityExecutor({ models, runSubagent: async run => deliver(run) })(request, hostContext());
  assert.equal(result.delivery?.text, 'Finalized delivery');
  assert.equal(Object.hasOwn(result, 'artifacts'), false);
});

for (const outcome of ['reject', 'cancel', 'missing_deliverable', 'error', 'aborted'] as const) {
  test(`${outcome} preserves the outcome`, async () => {
    const toolkit = staticToolkit();
    let finalized = false;
    const request = input('d1', [toolkit], { finalize: () => { finalized = true; } });
    const failure = new Error(outcome);
    const controller = new AbortController();
    const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
      if (outcome === 'error') throw failure;
      if (outcome === 'aborted') {
        controller.abort(failure);
        run.signal?.throwIfAborted();
      }
      const messages = [...run.messages, new AIMessage({ id: 'partial', content: 'Partial work' })];
      return { state: { messages }, messages, output: null,
        ...(outcome === 'reject' || outcome === 'cancel' ? { reviewDecision: outcome } : {}),
      };
    } });
    if (outcome === 'error' || outcome === 'aborted') {
      await assert.rejects(execute(request, { ...hostContext(), runnableConfig: { signal: controller.signal } }), (error) => error === failure);
    } else {
      const result = await execute(request, hostContext());
      assert.equal(result.status, 'missing_deliverable');
      assert.equal(result.reviewDecision, outcome === 'reject' || outcome === 'cancel' ? outcome : undefined);
      assert.equal(result.delivery, null);
    }
    assert.equal(finalized, outcome === 'missing_deliverable');
  });
}

test('overlapping calls keep contexts and authorizations separate', async () => {
  const toolkit = staticToolkit();
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const seen: SubagentRunInput[] = [];
  const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
    seen.push(run);
    const id = run.runtimeContext!.executionScope!.delegationId;
    arrivals += 1;
    if (arrivals === 2) release();
    await barrier;
    assert.equal(run.runtimeContext?.executionScope?.delegationId, id);
    return deliver(run, id);
  } });
  const first = input('d1', [toolkit]);
  const second = input('d2', [toolkit]);
  const grants = Object.freeze([{
    toolName: 'check', matcher: exactAuthorization('d1'), source: 'human' as const, createdAt: '2026-09-10T00:00:00Z',
  }]);
  const [a, b] = await Promise.all([
    execute(first, { ...hostContext(), review: { authorizations: grants } }), execute(second, hostContext()),
  ]);
  assert.notStrictEqual(seen[0].messages, seen[1].messages);
  assert.notEqual(seen[0].messages.at(-1)?.id, seen[1].messages.at(-1)?.id);
  assert.deepEqual(a.toolAuthorizations, grants);
  assert.notStrictEqual(a.toolAuthorizations, grants);
  assert.deepEqual(b.toolAuthorizations, []);
  for (const [result, id] of [[a, 'd1'], [b, 'd2']] as const) {
    assert.equal(result.delivery?.scope.delegationId, id);
  }
});

test('incomplete delegation identity is rejected before any execution', async () => {
  const request = input();
  const execute = createCapabilityExecutor({ models, runSubagent: async () => { throw new Error('Must not execute'); } });
  await assert.rejects(execute({ ...request, delegation: { ...request.delegation, id: '' } }, hostContext()), /complete delegation identity/);
});

test('default executor still invokes the existing createAgent-based subagent wrapper', async () => {
  const execute = createCapabilityExecutor({
    models: { act: new FakeToolCallingModel({ toolCalls: [[]] }) },
  });
  const result = await executeInTestSession(execute, input());
  assert.equal(result.status, 'returned');
  assert.ok(result.delivery?.text);
});

test('static tools and finalize share the host config identity', async () => {
  let called = false;
  let finalized = false;
  const probe = tool((_args, runtime) => {
    called = true;
    assert.equal(runtime.context?.workdir, '/workspace');
    assert.deepEqual(runtime.context?.executionScope, {
      threadId: 'thread1', runId: 'r1', delegationId: 'd1', workdir: '/workspace',
    });
    return 'Verified runtime context.';
  }, { name: 'probe', description: 'Inspect runtime context.', schema: z.object({}) });
  const toolkit = defineToolkit({
    name: 'probe_toolkit', description: 'Inspect the shared execution identity.',
    tools: [{ tool: probe }],
  });
  const execute = createCapabilityExecutor({
    models: { act: new FakeToolCallingModel({ toolCalls: [
      [{ id: 'probe-call', name: 'probe', args: {} }], [],
    ] }) },
  });
  const result = await executeInTestSession(execute, input('d1', [toolkit], { finalize: (_result, context) => {
    finalized = true;
    assert.equal(context.threadId, 'thread1');
  } }));
  assert.equal(result.status, 'returned');
  assert.equal(called, true);
  assert.equal(finalized, true);
});

test('real subagent execution accepts frozen history with stable IDs without changing it', async () => {
  const message = Object.freeze(new HumanMessage({ id: 'frozen-user', content: 'Prepare a document.' }));
  const before = message.toDict();
  const execute = createCapabilityExecutor({ models: { act: new FakeToolCallingModel({ toolCalls: [[]] }) } });
  const result = await executeInTestSession(execute, { ...input(), history: Object.freeze([message]) });
  assert.equal(result.status, 'returned');
  assert.deepEqual(message.toDict(), before);
});

for (const id of [undefined, '', '   ']) {
  test(`rejects history with ${JSON.stringify(id) ?? 'missing'} ID before execution without mutation`, async () => {
    const message = Object.freeze(new HumanMessage({ id, content: 'Prepare a document.' }));
    let executed = false;
    const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
      executed = true;
      return deliver(run);
    } });
    await assert.rejects(execute({ ...input(), history: [message] }, hostContext()), /history messages must have stable IDs/);
    assert.equal(message.id, id);
    assert.equal(executed, false);
  });
}

test('passes the complete formatted briefing to the model', async () => {
  const request = input();
  const briefing = '  # Current execution\n\n' + '- Preserve the supplied evidence.\n'.repeat(100) + '\nReturn a checked deliverable.  ';
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    const briefings = run.messages.filter(isDelegationBriefingMessage);
    assert.equal(briefings.length, 1);
    assert.ok(briefings[0].text.includes(briefing));
    assert.equal(run.runtimeContext?.executionScope?.delegationId, request.delegation.id);
    return deliver(run);
  } });
  const result = await execute({ ...request, delegation: { ...request.delegation, briefing } }, hostContext());
  assert.equal(result.status, 'returned');
});

test('Worker receives prior results in model history and a separate current briefing', async () => {
  const prior = createDeliveryResult({ id: 'prior-result', sourceLane: 'capability:general',
    delegationId: 'previous-delegation', runId: 'previous-run', deliveryId: 'previous-delivery',
    task: 'Verify the source data', result: 'Verified evidence remains in the tool result.', createdAt: '2026-09-15T00:00:00Z' });
  const orphan = createDeliveryResult({ id: 'orphan-result', sourceLane: 'capability:general',
    delegationId: 'orphan-delegation', runId: 'previous-run', deliveryId: 'orphan-delivery',
    task: 'Unpaired result', result: 'Not validated.', createdAt: '2026-09-15T00:00:00Z' });
  const request = input();
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    assert.deepEqual(run.promptSections.map(section => section.id), ['capability:general']);
    assert.ok(run.messages.includes(prior) && run.messages.includes(orphan));
    const { modelHistory: view, briefing } = run.continuation!;
    const result = view.find(message => message.id === prior.id);
    assert.ok(AIMessage.isInstance(result) && result.text.includes(prior.text));
    assert.ok(!view.some(message => message.id === orphan.id || ToolMessage.isInstance(message)));
    assert.ok(!view.some(isDelegationBriefingMessage));
    assert.ok(isDelegationBriefingMessage(briefing));
    assert.equal(briefing, run.messages.at(-1));
    return deliver(run);
  } });
  await execute({ ...request, history: [...request.history, ...withDeliveryCalls([prior]), orphan] }, hostContext());
});

test('projected dispatch IDs remain reserved for Worker tools and native history survives finalization', async () => {
  const prior = createDeliveryResult({ id: 'prior', sourceLane: 'capability:general', delegationId: 'previous',
    runId: 'past', deliveryId: 'evidence', task: 'Read', result: 'First result', createdAt: '2026-09-15T00:00:00Z' });
  const request = input('d1', [staticToolkit()], { finalize: (result, context) => {
    assert.ok(context.messages.includes(prior));
    const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.name === 'check');
    assert.ok(ToolMessage.isInstance(receipt) && receipt.tool_call_id);
    assert.notEqual(receipt.tool_call_id, prior.tool_call_id);
    assert.ok(result.messages.some(message => ToolMessage.isInstance(message) && message.id === prior.id
      && message.tool_call_id === prior.tool_call_id));
    return { output: receipt.text };
  } });
  const execute = createCapabilityExecutor({ models: { act: new FakeToolCallingModel({ toolCalls: [
    [{ id: prior.tool_call_id, name: 'check', args: {} }], [],
  ] }) } });
  const result = await executeInTestSession(execute, { ...request, history: [...withDeliveryCalls([prior]), ...request.history] });
  assert.equal(result.delivery?.text, 'ok');
});

test('executor forwards invocation usage without reconstructing a transcript', async () => {
  const tokenUsage = { inputTokens: 30, outputTokens: 5, totalTokens: 35 };
  const execute = createCapabilityExecutor({ models, runSubagent: async run => ({
    ...deliver(run), tokenUsage,
  }) });
  const result = await execute(input(), hostContext());
  assert.deepEqual(result.tokenUsage, tokenUsage);
  assert.equal('messages' in result, false);
});

test('Worker owns framework tool errors without tagging Root or the briefing', async () => {
  const request = input('retry', [staticToolkit()], { finalize: result => {
    const scope = messageScope(request);
    const selected = queryAgentMessages(result.messages).delegation(scope).select().messages;
    assert.deepEqual(selected.map(message => message.type), ['ai', 'tool', 'ai']);
    const [call, receipt] = selected;
    assert.ok(AIMessage.isInstance(call) && ToolMessage.isInstance(receipt));
    assert.equal(receipt.tool_call_id, call.tool_calls?.[0].id);
    assert.equal(receipt.status, 'error');
    const external = result.messages.filter(message => !getAgentMessageDelegationScope(message));
    assert.deepEqual(external.map(message => message.id), ['user', 'briefing:retry']);
  } });
  const execute = createCapabilityExecutor({ models: { act: new FakeToolCallingModel({ toolCalls: [
    [{ id: 'invalid', name: 'missing_check', args: {} }], [],
  ] }) } });
  await executeInTestSession(execute, request);
});

for (const modelInputModalities of [undefined, ['text', 'image', 'file'] as const]) {
  test(`capability options reach tool runtime with ${modelInputModalities?.join(',') ?? 'text-only default'}`, async () => {
    let called = false;
    const probe = tool((_args, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
      called = true;
      assert.deepEqual(runtime.context.modelInputModalities, modelInputModalities ?? ['text']);
      return 'Verified model metadata.';
    }, { name: 'probe_model', description: 'Inspect model metadata.', schema: z.object({}) });
    const toolkit = defineToolkit({ name: 'model_probe', description: 'Inspect model.', tools: [{ tool: probe }] });
    const execute = createCapabilityExecutor({
      models: { act: new FakeToolCallingModel({ toolCalls: [
        [{ id: 'probe-call', name: 'probe_model', args: {} }], [],
      ] }) },
      modelInputModalities,
    });
    const baseContext = hostContext();
    const context = { ...baseContext, runnableConfig: { ...baseContext.runnableConfig, context: {
      workdir: '/workspace', modelInputModalities: ['image'],
    } } };
    await executeInTestSession(execute, input('d1', [toolkit]), context);
    assert.equal(called, true);
  });
}
