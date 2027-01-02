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
import { createSubagent } from '../../../subagent/createSubagent';
import { markSubagentGuardStop } from '../../../subagent/guardStop';
import type { AgentModels } from '../../../types/agent';
import { defineInstructionDocument } from '../../../types/capability';
import { defineToolkit, type AgentToolkit } from '../../../types/toolkit';
import type { SubagentRunInput, SubagentRuntimeContext } from '../../../types/subagent';
import { EVIDENCE_LANE, getAgentMessageDelegationScope, queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import { isDelegationBriefingMessage } from '../delegation/briefing';

import { compileAgentRegistry } from '../registry';
import { exactAuthorization } from '../../../autoReview/reviewAuthorizations';
import { createCapabilityExecutor, type CapabilityExecutionContext, type CapabilityExecutionInput } from './index';
import { createAgentTestSession } from '../../../testing/agentTestSession';

const models = { act: { invoke: () => { throw new Error('Unexpected model call'); } } } as unknown as AgentModels;

function input(id = 'd1', toolkits: AgentToolkit[] = []): CapabilityExecutionInput {
  const registry = compileAgentRegistry({
    toolkits,
    capabilities: [{
      name: 'general', description: 'Execute a task.', uses: toolkits.map(({ name }) => name),
      instructions: defineInstructionDocument({ content: 'Execute the delegated task.' }),
    }],
  });
  return {
    capability: registry.capabilities[0],
    delegation: {
      id, runId: 'r1',
      task: `Prepare ${id}`, briefing: 'Execute the planned work and return evidence.',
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

test('only a complete earlier Note batch for this work item enters the model briefing as data', async () => {
  const request = input();
  const workItemId = 'w1';
  const source = { lane: EVIDENCE_LANE, threadId: 'thread1', workItemId, capability: 'general',
    delegationId: 'prior', runId: 'r0', task: 'Earlier objective' };
  const payload = 'x'.repeat(12_000) + 'receipt-end';
  const note = 'intermediate]]>data';
  const history = [...request.history];
  for (const [id, meta] of Object.entries({
    valid: source, foreign: { ...source, capability: 'other' },
    current: { ...source, delegationId: request.delegation.id },
    incomplete: { ...source, delegationId: 'partial' },
  })) {
    const call = { id: 'read"&', name: 'inspect', args: { file: 'report.txt' } };
    history.push(setAgentMessageMetadata(new AIMessage({ id, content: id === 'valid' ? note : id,
      tool_calls: [call] }), meta));
    history.push(setAgentMessageMetadata(new ToolMessage({ id: id + '-return', tool_call_id: call.id,
      name: call.name, content: id === 'valid' ? payload : id + '-receipt', artifact: 'private-artifact',
    }), id === 'incomplete' ? source : meta));
  }
  history.push(setAgentMessageMetadata(new AIMessage({ id: 'final', content: 'standalone-final' }), source));
  const before = history.map(message => message.toDict());
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    assert.ok(run.delegation);
    const { briefing, modelHistory } = run.delegation;
    assert.deepEqual(modelHistory.map(message => message.id), ['user']);
    assert.equal(briefing.id, run.messages.at(-1)?.id);
    assert.equal(run.messages.some(message => message.text.includes(payload)), false);
    assert.ok(briefing.text.includes(payload));
    assert.ok(briefing.text.includes(JSON.stringify({ file: 'report.txt' })));
    assert.ok(briefing.text.includes('read&quot;&amp;'));
    assert.ok(briefing.text.replaceAll(']]]]><![CDATA[>', ']]>').includes(note));
    for (const excluded of ['foreign-receipt', 'current-receipt', 'incomplete-receipt', 'private-artifact', 'standalone-final']) {
      assert.equal(briefing.text.includes(excluded), false);
    }
    return deliver(run);
  } });
  await execute({ ...request, delegation: { ...request.delegation, workItemId }, history }, hostContext());
  assert.deepEqual(history.map(message => message.toDict()), before);
});

test('executor returns explicit output without copying subagent messages', async () => {
  const execute = createCapabilityExecutor({ models, runSubagent: async (run) => ({
    state: { messages: run.messages }, messages: run.messages, output: 'Final output independent of private history.',
  }) });
  const first = await execute(input(), hostContext());
  const second = await execute(input(), hostContext());
  assert.equal(first.status, 'returned');
  assert.equal(first.delivery?.text, 'Final output independent of private history.');
  assert.ok(first.delivery && !('id' in first.delivery));
  assert.deepEqual(second.delivery, first.delivery);
});

for (const output of ['Finished', null]) {
  test(`executor reads Toolkit results without scanning historical or current tool artifacts (${output ?? 'no text'})`, async () => {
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
      return { state: { messages, publishedReports: refs, deliverables: null }, messages, output };
    } });
    const result = await execute(request, hostContext());
    assert.deepEqual(result.deliverables, refs);
    assert.equal(result.status, 'returned');
    assert.equal(result.delivery?.text ?? null, output);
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

test('executor projects selected Toolkit private fields in uses order and keeps the first URI value', async () => {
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
  const request = input('d1', [first, second]);
  const registry = compileAgentRegistry({ toolkits: [unselected, second, first], capabilities: [request.capability.capability] });
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    assert.deepEqual(Object.keys(run.stateSchema!.fields), ['reportReceipts', 'savedLinks']);
    return { ...deliver(run), state: { reportReceipts: reports, savedLinks: links } };
  } });
  const result = await execute({ ...request, capability: registry.capabilities[0] }, hostContext());
  assert.deepEqual(calls, ['reports', 'links']);
  assert.deepEqual(result.deliverables, [...reports, links[2]]);
  assert.equal(result.delivery?.text, 'Delivered');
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

test('a Toolkit getter failure stops collection without replacing the error', async () => {
  for (const failure of [new Error('Result projection failed'), new DOMException('Aborted', 'AbortError')]) {
    let continued = false;
    const toolkit = resultToolkit('failed', () => { throw failure; });
    const next = resultToolkit('next', () => { continued = true; return { deliverables: [] }; });
    const execute = createCapabilityExecutor({ models, runSubagent: async run => deliver(run) });
    await assert.rejects(execute(input('d1', [toolkit, next]), hostContext()),
      error => error === failure);
    assert.equal(continued, false);
  }
});

for (const cancellation of ['before_collection', 'during_getter'] as const) {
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
    const request = input('d1', [toolkit, next]);
    await assert.rejects(execute(request, { ...hostContext(), runnableConfig: { signal: controller.signal } }), error => error === reason);
    assert.deepEqual(calls, cancellation === 'before_collection' ? [] : ['getter']);
  });
}

for (const output of ['', '  ']) {
  test(`blank Worker output (${JSON.stringify(output)}) yields no delivery`, async () => {
    const execute = createCapabilityExecutor({ models, runSubagent: async run => deliver(run, output) });
    const result = await execute(input(), hostContext());
    assert.equal(result.status, 'returned');
    assert.equal(result.stopReason, undefined);
    assert.equal(result.delivery, null);
  });
}

for (const stopReason of [undefined, 'subagent_iteration_limit_reached', 'subagent_context_limit_reached'] as const) {
  test(`executor retains a completed tool batch and Toolkit references without final text (${stopReason ?? 'returned'})`, async () => {
    const deliverables = [{ uri: 'artifact://current/report.txt' }];
    const request = input('d1', [resultToolkit('reports', () => ({ deliverables }))]);
    const scope = messageScope(request);
    const execute = createCapabilityExecutor({ models, runSubagent: async run => {
      const note = new AIMessage({ id: 'note', content: 'Publishing the report.',
        tool_calls: [{ id: 'call', name: 'publish', args: {} }] });
      const receipt = new ToolMessage({ id: 'receipt', name: 'publish', tool_call_id: 'call', content: 'Published.' });
      const tail = new AIMessage({ id: 'tail', content: stopReason ? 'Budget reached.' : '' });
      if (stopReason) markSubagentGuardStop(tail, stopReason);
      const messages = [...run.messages, ...[note, receipt, tail].map(m => setAgentMessageMetadata(m, scope))];
      return { state: { messages }, messages, output: null, stopReason };
    } });
    const result = await execute(request, hostContext());
    assert.equal(result.status, stopReason ? 'stopped' : 'returned');
    assert.equal(result.stopReason, stopReason);
    assert.equal(result.delivery, null);
    assert.deepEqual(result.deliverables, deliverables);
    assert.deepEqual(result.evidence.map(message => message.id), ['note', 'receipt']);
  });
}

for (const outcome of ['error', 'aborted'] as const) {
  test(`${outcome} preserves the outcome`, async () => {
    const toolkit = staticToolkit();
    const request = input('d1', [toolkit]);
    const failure = new Error(outcome);
    const controller = new AbortController();
    const execute = createCapabilityExecutor({ models, runSubagent: async (run) => {
      if (outcome === 'error') throw failure;
      controller.abort(failure);
      return deliver(run);
    } });
    await assert.rejects(execute(request, { ...hostContext(), runnableConfig: { signal: controller.signal } }), (error) => error === failure);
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

test('static tools receive the host execution scope', async () => {
  let called = false;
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
  const result = await executeInTestSession(execute, input('d1', [toolkit]));
  assert.equal(result.status, 'returned');
  assert.equal(called, true);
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
    delegationId: 'previous-delegation', runId: 'previous-run',
    task: 'Verify the source data', result: 'Verified evidence remains in the tool result.', createdAt: '2026-09-15T00:00:00Z' });
  const orphan = createDeliveryResult({ id: 'orphan-result', sourceLane: 'capability:general',
    delegationId: 'orphan-delegation', runId: 'previous-run',
    task: 'Unpaired result', result: 'Not validated.', createdAt: '2026-09-15T00:00:00Z' });
  const request = input();
  const execute = createCapabilityExecutor({ models, runSubagent: async run => {
    assert.deepEqual(run.promptSections.map(section => section.id), ['capability:general']);
    assert.ok(run.messages.includes(prior) && run.messages.includes(orphan));
    const { modelHistory: view, briefing } = run.delegation!;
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

test('projected dispatch IDs remain reserved for Worker tools and native history remains intact', async () => {
  const prior = createDeliveryResult({ id: 'prior', sourceLane: 'capability:general', delegationId: 'previous',
    runId: 'past', task: 'Read', result: 'First result', createdAt: '2026-09-15T00:00:00Z' });
  const request = input('d1', [staticToolkit()]);
  const execute = createCapabilityExecutor({
    models: { act: new FakeToolCallingModel({ toolCalls: [
      [{ id: prior.tool_call_id, name: 'check', args: {} }], [],
    ] }) },
    runSubagent: async run => {
      assert.ok(run.messages.includes(prior));
      const result = await createSubagent(run);
      const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.name === 'check');
      assert.ok(ToolMessage.isInstance(receipt) && receipt.tool_call_id);
      assert.notEqual(receipt.tool_call_id, prior.tool_call_id);
      assert.equal(receipt.text, 'ok');
      const projected = result.messages.find(message => message.id === prior.id);
      assert.ok(AIMessage.isInstance(projected) && projected.text.includes(prior.text));
      assert.equal(getAgentMessageDelegationScope(projected), null);
      const original = run.messages.find(message => message.id === prior.id);
      assert.ok(ToolMessage.isInstance(original) && original.tool_call_id === prior.tool_call_id);
      assert.equal(original, prior);
      return result;
    },
  });
  const result = await executeInTestSession(execute, { ...request, history: [...withDeliveryCalls([prior]), ...request.history] });
  assert.equal(result.status, 'returned');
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
  const request = input('retry', [staticToolkit()]);
  const execute = createCapabilityExecutor({
    models: { act: new FakeToolCallingModel({ toolCalls: [
      [{ id: 'invalid', name: 'missing_check', args: {} }], [],
    ] }) },
    runSubagent: async run => {
      const result = await createSubagent(run);
      const selected = queryAgentMessages(result.messages).delegation(messageScope(request)).select().messages;
      assert.deepEqual(selected.map(message => message.type), ['ai', 'tool', 'ai']);
      const [call, receipt] = selected;
      assert.ok(AIMessage.isInstance(call) && ToolMessage.isInstance(receipt));
      assert.equal(receipt.tool_call_id, call.tool_calls?.[0].id);
      assert.equal(receipt.status, 'error');
      const external = result.messages.filter(message => !getAgentMessageDelegationScope(message));
      assert.deepEqual(external.map(message => message.id), ['user', 'briefing:retry']);
      return result;
    },
  });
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
