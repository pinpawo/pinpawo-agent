import { createDeliveryResult, withDeliveryCalls } from '../../../../testing/capabilityDelivery';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';
import { runAgent } from '../../../runAgent';
import { createAgentTestSession } from '../../../../testing/agentTestSession';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defineInstructionDocument, type AgentCapability } from '../../../../types/capability';
import type { AgentRuntimeContext } from '../../../../runtime/context';
import { composeSystemPrompt } from '../../../../prompts/systemPrompt';
import { compileAgentRegistry } from '../../registry';
import { buildEntryAnswerSystemPrompt } from '../../prompts';
import type { RunSupervisorInput } from '../../runSupervisor/runner';
import { buildOrchestratorRunInput } from '../../state';
import type { OrchestratorConfig } from '../../types';
import { createOrchestratorGraph as createRuntimeGraph } from '../graph';
import { withScriptedDelegation, type ScriptedSupervisorRunner } from '../../runSupervisor/testing';

const threadId = 'entry-answer-test';

function createOrchestratorGraph(config: Omit<OrchestratorConfig, 'runSupervisorRunner' | 'checkpoint'> & {
  runSupervisorRunner?: ScriptedSupervisorRunner;
  checkpoint?: OrchestratorConfig['checkpoint'];
}) {
  return createRuntimeGraph({
    ...config, checkpoint: config.checkpoint ?? createAgentTestSession(threadId).checkpoint,
    runSupervisorRunner: config.runSupervisorRunner ? withScriptedDelegation(config.runSupervisorRunner) : undefined,
  });
}
import { createEntryRoutingTools, entryPlanMessage, PLAN_REQUEST_TOOL_NAME } from './entryAnswer';
import { createContextCompactionMessage } from '../../contextCompaction';
import {
  ENTRY_ROUTING_LANE,
  createEntryGoal,
  queryAgentMessages,
  getAgentMessageRunId,
  isEntryRoutingMessage,
  mainConversationMessages,
  setAgentMessageMetadata,
} from '../../../messages';

/** Read the facts back out of the <supervisor_snapshot> projection. */
function readSnapshot(text: string) {
  const origin = text.match(/origin="([^"]+)"/);
  if (!origin) throw new Error(`Not a supervisor snapshot: ${text}`);
  const goal = text.match(/<goal>\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>/);
  const plan = [...text.matchAll(
    /<item capability="([^"]+)" status="([^"]+)">\s*<objective>\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>/g,
  )].map(([, capability, status, objective]) => ({ capability, status, objective }));
  return { origin: origin[1], goal: goal ? goal[1] : null, plan };
}

function readCapabilityManifest(text: string) {
  const manifest = text.match(/<capability_routing_manifest\b([^>]*)>([\s\S]*?)<\/capability_routing_manifest>/);
  assert.ok(manifest, 'Entry must receive the current capability manifest.');
  return {
    defaultCapabilityName: manifest[1].match(/\bdefault="([^"]+)"/)?.[1],
    capabilities: [...manifest[2].matchAll(/<capability name="([^"]+)">([\s\S]*?)<\/capability>/g)].map(([, name, body]) => ({
      name,
      purpose: body.match(/<purpose>\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>/)?.[1],
      toolkits: [...body.matchAll(/<toolkit name="([^"]+)">([\s\S]*?)<\/toolkit>/g)].map(([, toolkitName, toolkitBody]) => ({
        name: toolkitName,
        description: toolkitBody.match(/<description>\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>/)?.[1],
      })),
    })),
  };
}

function entryCapability(): AgentCapability {
  return {
    name: `cap_${randomUUID().replaceAll('-', '')}`,
    description: randomUUID(),
    uses: [],
    instructions: defineInstructionDocument({ content: randomUUID() }),
  };
}

type EntryRoutingTool = ReturnType<typeof createEntryRoutingTools>[number];

function entryToolDescriptions(tools: readonly EntryRoutingTool[]) {
  return tools.map(({ name, description, schema }) => ({
    name, description, argumentDescription: Object.values(schema.shape)[0].description,
  }));
}

function observeEntryBindings(respond: (messages: BaseMessage[]) => AIMessage) {
  const invocations: Array<{ messages: BaseMessage[]; tools: EntryRoutingTool[]; options: unknown }> = [];
  const model = {
    bindTools: (tools: EntryRoutingTool[], options: unknown) => ({
      invoke: async (messages: BaseMessage[]) => {
        invocations.push({ messages, tools, options });
        return respond(messages);
      },
    }),
  } as unknown as BaseChatModel;
  return { model, invocations };
}



function readLatestHumanText(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?._getType() !== 'human') continue;
    const text = typeof message.content === 'string' ? message.content : message.text;
    if (text.trim()) return text;
  }
  return 'Execute the requested task.';
}

function entryAnswerModel(
  mode: 'direct' | 'plan',
  onEntryInvoke?: (messages: BaseMessage[]) => void,
  planGoal?: string,
  onAnswerInvoke?: (messages: BaseMessage[]) => void,
) {
  let boundCalls = 0;
  let resultCalls = 0;
  const model = {
    bindTools: () => ({
      invoke: async (messages: BaseMessage[]) => {
        boundCalls += 1;
        onEntryInvoke?.(messages);
        return mode === 'plan'
          ? new AIMessage({
              content: '',
              tool_calls: [{
                id: 'call-plan-request',
                name: PLAN_REQUEST_TOOL_NAME,
                // Default to echoing the current request, as a real model does
                // when it already states the goal; planGoal covers the
                // continuation-utterance case.
                args: { goal: planGoal ?? readLatestHumanText(messages) },
              }],
            })
          : new AIMessage('可以，现有信息足够直接回答。');
      },
    }),
    invoke: async (messages: BaseMessage[]) => {
      onAnswerInvoke?.(messages);
      resultCalls += 1;
      return new AIMessage('当前没有可用的 Capability。');
    },
  } as unknown as BaseChatModel;
  return {
    model,
    counts: () => ({ boundCalls, resultCalls }),
  };
}

function invokeConfig() {
  return {
    configurable: {
      thread_id: threadId,
      registry: compileAgentRegistry({ capabilities: [], toolkits: [] }),
    },
  };
}

function latestGoal(input: { messages: readonly BaseMessage[] }) {
  return queryAgentMessages(input.messages).goals('latest').select().messages[0]?.text;
}

test('Entry rejects a blank user request before model invocation', async () => {
  const scripted = entryAnswerModel('direct');
  const graph = createOrchestratorGraph({ models: { act: scripted.model } });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage('   ')]), invokeConfig()), /HumanMessage/);
  assert.equal(scripted.counts().boundCalls, 0);
});

test('Entry Answer returns an ordinary reply without invoking Supervisor', async () => {
  const scripted = entryAnswerModel('direct');
  let plannerCalls = 0;
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke() {
        plannerCalls += 1;
        return {
          reply: '当前没有可用的 Capability。',
        };
      },
    },
  });

  const result = await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage('这个方案还有更好的选择吗？')]),
    invokeConfig(),
  );

  assert.deepEqual(scripted.counts(), { boundCalls: 1, resultCalls: 0 });
  assert.equal(plannerCalls, 0);
  assert.equal(latestGoal(result), undefined);
  assert.deepEqual(
    result.messages.map((message) => message.content),
    ['这个方案还有更好的选择吗？', '可以，现有信息足够直接回答。'],
  );
});

test('plan_request commits its routing pair to Root before Supervisor reads it', async () => {
  const scripted = entryAnswerModel('plan');
  const supervisorInputs: RunSupervisorInput[] = [];
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke(input) {
        supervisorInputs.push(input);
        return {
          reply: '当前没有可用的 Capability。',
        };
      },
    },
  });
  const request = '读取仓库文件并检查当前实现。';

  const result = await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(request)]),
    invokeConfig(),
  );

  assert.deepEqual(scripted.counts(), { boundCalls: 1, resultCalls: 0 });
  assert.equal(latestGoal(supervisorInputs[0]), request);
  assert.equal(supervisorInputs[0].replan, undefined);
  assert.equal(supervisorInputs[0]?.messages.some((message) => message.content === request), true);
  assert.equal(latestGoal(result), request);
  assert.equal(result.messages.some((message) => ToolMessage.isInstance(message) && message.name === PLAN_REQUEST_TOOL_NAME), true);
  assert.equal(result.messages.some((message) => (
    AIMessage.isInstance(message)
    && message.tool_calls?.some((call) => call.name === PLAN_REQUEST_TOOL_NAME)
  )), true);
  assert.equal(result.messages.at(-1)?.content, '当前没有可用的 Capability。');
});

test('Entry routes the goal while runtime hints reach Supervisor independently and expire on the next run', async () => {
  const hints = [
    { source: randomUUID(), instruction: randomUUID(), focus: randomUUID() },
    undefined,
    { source: randomUUID(), instruction: randomUUID() },
  ];
  const goals = hints.map(() => randomUUID());
  let index = 0;
  const observed = observeEntryBindings(() => new AIMessage({ content: '', tool_calls: [{
    id: randomUUID(), name: PLAN_REQUEST_TOOL_NAME, args: { goal: goals[index] },
  }] }));
  const supervisorInputs: RunSupervisorInput[] = [];
  const graph = createOrchestratorGraph({
    models: { act: observed.model, answer: observed.model }, checkpoint: new MemorySaver(),
    runSupervisorRunner: { async invoke(input) { supervisorInputs.push(input); return { reply: randomUUID() }; } },
  });
  for (; index < hints.length; index += 1) {
    const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(randomUUID())]), {
      ...invokeConfig(), ...(hints[index] ? { context: { hint: hints[index] } } : {}),
    });
    const input = supervisorInputs[index];
    assert.deepEqual(input.hint, hints[index]);
    assert.equal('hint' in input, hints[index] !== undefined);
    assert.equal(latestGoal(input), goals[index]);
    assert.equal(latestGoal(result), goals[index]);
    const invocation = observed.invocations[index];
    assert.deepEqual(entryToolDescriptions(invocation.tools), entryToolDescriptions(createEntryRoutingTools()));
    assert.equal(invocation.messages[0].text, buildEntryAnswerSystemPrompt(false));
    const hintMessages = invocation.messages.filter(message => message.text.startsWith('<invocation_hint '));
    assert.equal(hintMessages.length, hints[index] ? 1 : 0);
    for (const hint of hints) {
      if (!hint) continue;
      for (const value of Object.values(hint)) {
        assert.equal(invocation.messages.some(message => message.text.includes(value)), false);
        assert.equal(result.messages.some(message => message.text.includes(value)), false);
        assert.equal(latestGoal(input).includes(value), false);
      }
    }
  }
});

for (const route of ['plan_request', 'delegate_once'] as const) test(`${route} hands off only pending items with the accepted routing intent`, async () => {
  const request = route === 'plan_request' ? 'Change the hotel and arrange a shuttle.' : 'Check the hotel address.';
  const scripted = observeEntryBindings(messages => {
    // A rejected plan_request must not turn a later successful Once into a replan.
    if (route === 'delegate_once' && !messages.some(ToolMessage.isInstance)) {
      return new AIMessage({ content: '', tool_calls: [{ name: 'plan_request', id: 'invalid', args: {} }] });
    }
    return new AIMessage({ content: '', tool_calls: [{
      name: route, id: 'accepted', args: route === 'plan_request' ? { goal: request } : { objective: request },
    }] });
  });
  const supervisorInputs: RunSupervisorInput[] = [];
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: { async invoke(input) { supervisorInputs.push(input); return { reply: '已收到。' }; } },
  });
  const saved = { idPrefix: 'trip', items: [
    { id: 'trip-1', capability: 'general', objective: 'Book the flight.', status: 'completed' as const },
    { id: 'trip-2', capability: 'general', objective: 'Book the hotel.', status: 'pending' as const },
    { id: 'trip-3', capability: 'general', objective: 'Rent a car.', status: 'superseded' as const },
  ] };
  const output = await graph.invoke({ ...buildOrchestratorRunInput([new HumanMessage(request)]),
    workQueue: saved, workQueueRunId: 'earlier-run' }, invokeConfig());
  const { capability, objective, status } = saved.items[1];
  assert.deepEqual(readSnapshot(scripted.invocations[0].messages[1].text), {
    origin: 'previous_run', goal: null, plan: [{ capability, objective, status }],
  });
  assert.equal(supervisorInputs[0]?.mode, 'entry');
  assert.equal(supervisorInputs[0].replan, route === 'plan_request' ? true : undefined);
  assert.equal(latestGoal(supervisorInputs[0]), request);
  assert.deepEqual(supervisorInputs[0].workQueue.items, [saved.items[1]]);
  assert.deepEqual(output.workQueue, supervisorInputs[0].workQueue);
  assert.equal(output.workQueueRunId, output.runId);
});

for (const { scenario, hasExternalContext } of (['keep', 'widen'] as const)
  .flatMap(scenario => [false, true].map(hasExternalContext => ({ scenario, hasExternalContext })))) {
  test(`continue adopts the saved plan and ${scenario === 'keep' ? 'omits' : 'publishes'} a fresh goal with external context ${hasExternalContext}`, async () => {
    const supervisorInputs: RunSupervisorInput[] = [];
    const widened = 'Plan the trip and book the restaurant.';
    const model = { bindTools: () => ({ invoke: async () => new AIMessage({ content: '', tool_calls: [{
      id: 'continue', name: 'continue', args: scenario === 'widen' ? { goal: widened } : {},
    }] }) }) } as unknown as BaseChatModel;
    const graph = createOrchestratorGraph({ models: { act: model, answer: model },
      runSupervisorRunner: { async invoke(input) { supervisorInputs.push(input); return { reply: '继续。' }; } } });
    const saved = { idPrefix: 'trip', items: [
      { id: 'trip-1', capability: 'general', objective: 'Book the hotel.', status: 'pending' as const },
    ] };
    const previousRunId = 'earlier-run';
    const prior = createEntryGoal(previousRunId, 'Plan the trip.');
    const fresh = buildOrchestratorRunInput([new HumanMessage(scenario === 'keep' ? '继续。' : '接着做，顺便订餐厅。')]);
    const output = await graph.invoke({ ...fresh, messages: [prior, ...fresh.messages],
      workQueue: saved, workQueueRunId: previousRunId }, {
      ...invokeConfig(),
      ...(hasExternalContext ? { context: { workdir: null, systemPromptSections: [{ id: randomUUID(), content: randomUUID() }] } } : {}),
    });
    assert.equal(supervisorInputs[0]?.mode, 'boundary');
    assert.equal(supervisorInputs[0].replan, undefined);
    assert.equal(output.workQueueRunId, output.runId);
    assert.deepEqual(supervisorInputs[0].workQueue, saved);
    const goals = queryAgentMessages(supervisorInputs[0].messages).goals('all').select().messages;
    assert.deepEqual(goals.map(m => m.text), scenario === 'keep' ? [prior.text] : [prior.text, widened]);
    assert.deepEqual(goals.map(getAgentMessageRunId), scenario === 'keep' ? [previousRunId] : [previousRunId, output.runId]);
  });
}

test('Entry Answer preserves the current textual HumanMessage exactly', async () => {
  const scripted = entryAnswerModel('plan');
  let plannerRequest = '';
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke(input) {
        plannerRequest = latestGoal(input);
        return {
          reply: '当前没有可用的 Capability。',
        };
      },
    },
  });
  const request = '  读取仓库。\n\n保留这个排版。  ';

  const result = await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(request)]),
    invokeConfig(),
  );

  assert.equal(latestGoal(result), request);
  assert.equal(plannerRequest, request);
});

test('Entry Answer resolves a continuation utterance into the goal it refers back to', async () => {
  const resolvedGoal = '把 docs/ 下的接口文档同步到最新实现。';
  const scripted = entryAnswerModel('plan', undefined, resolvedGoal);
  let plannerRequest = '';
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke(input) {
        plannerRequest = latestGoal(input);
        return {
          reply: '当前没有可用的 Capability。',
        };
      },
    },
  });

  const result = await graph.invoke(
    buildOrchestratorRunInput([
      new HumanMessage('帮我把 docs/ 下的接口文档同步到最新实现，先别动测试。'),
      new AIMessage('好的，我先确认一下范围：只更新 docs/ 下的接口文档，不改测试，对吗？'),
      new HumanMessage('嗯。开始吧'),
    ]),
    invokeConfig(),
  );

  // The continuation utterance never becomes the run goal: everything
  // downstream needs a request that stands on its own.
  assert.equal(latestGoal(result), resolvedGoal);
  assert.equal(plannerRequest, resolvedGoal);
});

test('Entry Answer receives normalized main conversation and excludes delegation lanes', async () => {
  let entryMessages: BaseMessage[] = [];
  const scripted = entryAnswerModel('direct', (messages) => {
    entryMessages = messages;
  });
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke() {
        throw new Error('Supervisor must not run for a direct reply.');
      },
    },
  });
  const compaction = createContextCompactionMessage('更早的主对话摘要。', 4);
  const laneMessage = new AIMessage('不应进入 Entry Answer 的 delegation lane。');
  setAgentMessageMetadata(laneMessage, {
    lane: 'capability:general',
    runId: 'older-run',
    delegationId: 'older-delegation',
  });
  const currentRequest = '这个方案还有更好的选择吗？';

  await graph.invoke(buildOrchestratorRunInput([
    compaction,
    new HumanMessage('之前我们在讨论 Entry 架构。'),
    new AIMessage('可以将 Answer 放在 Supervisor 之前。'),
    laneMessage,
    new HumanMessage(currentRequest),
  ]), invokeConfig());

  assert.deepEqual(readSnapshot(entryMessages[1].text), { origin: 'none', goal: null, plan: [] });
  assert.deepEqual(entryMessages.slice(2).map((message) => message.content), [
    compaction.content,
    '之前我们在讨论 Entry 架构。',
    '可以将 Answer 放在 Supervisor 之前。',
    currentRequest,
  ]);
  assert.equal(entryMessages.includes(laneMessage), false);
});

test('Entry sees prior execution data in conversation order without earlier routing or goal messages', async () => {
  let entryMessages: BaseMessage[] = [];
  const scripted = entryAnswerModel('direct', (messages) => {
    entryMessages = messages;
  });
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke() {
        throw new Error('Supervisor must not run for a direct reply.');
      },
    },
  });
  const announce = createDeliveryResult({
    id: 'delegation-announce:run-1:delegation-1:announce-1',
    sourceLane: 'capability:general',
    delegationId: 'delegation-1',
    runId: 'run-1',
    task: '检查仓库状态',
    result: 'EXECUTED_RESULT_MARKER',
    createdAt: '2026-08-23T00:00:00.000Z',
  });

  const request = setAgentMessageMetadata(new HumanMessage('帮我检查仓库状态。'), { runId: 'run-1' });
  const route = (runId: string) => {
    const meta = { runId, lane: ENTRY_ROUTING_LANE };
    const call = { id: `route-${runId}`, name: 'delegate_once', args: { objective: request.text } };
    return [
      setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [call] }), meta),
      setAgentMessageMetadata(new ToolMessage({ name: call.name, tool_call_id: call.id, content: 'OK' }), meta),
    ];
  };
  const fresh = buildOrchestratorRunInput([new HumanMessage('把刚才的执行结果再说明一下。')]);
  const summary = createContextCompactionMessage('Earlier request.', 3);
  const output = await graph.invoke({
    ...fresh,
    messages: [summary, ...route('compacted'), request, ...route('run-1'), createEntryGoal('run-1', randomUUID()),
      ...withDeliveryCalls([announce]), ...fresh.messages],
  }, invokeConfig());

  const visible = entryMessages.slice(2);
  assert.deepEqual(visible.map(m => m._getType()), ['ai', 'human', 'ai', 'human']);
  assert.equal(visible[0].text, summary.text);
  assert.equal(visible[1].text, request.text);
  assert.equal(visible[2].id, announce.id);
  assert.ok(visible[2].text.includes(announce.text));
  assert.equal(visible[3].text, fresh.messages[0].text);
  assert.equal(output.messages.filter(isEntryRoutingMessage).length, 4);
  assert.ok(output.messages.some(m => m.id === announce.id && ToolMessage.isInstance(m) && m.artifact));
});

function routingScript(turns: AIMessage[], entryAnswerToolOptions?: Record<string, unknown>) {
  const seen: BaseMessage[][] = [];
  const bindOptions: unknown[] = [];
  const model = {
    bindTools: (_tools: unknown, options?: unknown) => (bindOptions.push(options), {
      invoke: async (messages: BaseMessage[]) => {
        seen.push(messages);
        const next = turns[seen.length - 1];
        if (!next) throw new Error('Unexpected Entry turn.');
        return next;
      },
    }),
    invoke: async () => new AIMessage('当前没有可用的 Capability。'),
  } as unknown as BaseChatModel;
  const requests: string[] = [];
  const graph = createOrchestratorGraph({
    models: { act: model, answer: model },
    entryAnswerToolOptions,
    runSupervisorRunner: { async invoke(input) { requests.push(latestGoal(input)); return { reply: 'done' }; } },
  });
  return { graph, seen, requests, bindOptions };
}

test('Entry routing asks the provider for a single routing call when invoked', async () => {
  const { graph, bindOptions } = routingScript([new AIMessage(randomUUID())]);
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(randomUUID())]), invokeConfig());
  assert.deepEqual(bindOptions, [{ parallel_tool_calls: false }]);
});

test('Entry routing forwards host-selected tool binding options in both context modes', async () => {
  const options = { tool_choice: { type: 'auto', disable_parallel_tool_use: true } };
  const { graph, bindOptions } = routingScript([new AIMessage(randomUUID()), new AIMessage(randomUUID())], options);
  for (const hasExternalContext of [false, true]) await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(randomUUID())]), {
      ...invokeConfig(),
      ...(hasExternalContext ? { context: { workdir: null, systemPromptSections: [{ id: randomUUID(), content: randomUUID() }] } } : {}),
    },
  );
  assert.deepEqual(bindOptions, [options]);
});

test('Entry hands off once when a streamed turn also carries its call as a content block', async () => {
  // A streamed turn can keep the provider's call as a `tool_call`
  // content block; rewriting only tool_calls used to leave both IDs on the
  // message, so the handoff saw two calls and Entry looped on its own error.
  const call = { id: 'call-A', name: PLAN_REQUEST_TOOL_NAME, args: { goal: '截图所有页面' } };
  const { graph, seen, requests } = routingScript([new AIMessage({
    content: [{ type: 'reasoning', reasoning: 'think' }, { type: 'tool_call', ...call }],
    tool_calls: [call],
    additional_kwargs: { tool_calls: [{ id: 'call-A', type: 'function', function: { name: PLAN_REQUEST_TOOL_NAME, arguments: '{}' } }] },
    response_metadata: { output_version: 'v1' },
  })]);
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('其他截图也截下来')]), invokeConfig());
  assert.equal(seen.length, 1);
  assert.deepEqual(requests, ['截图所有页面']);
  const routed = output.messages.find((message) => AIMessage.isInstance(message) && message.tool_calls?.length) as AIMessage;
  assert.equal(routed.tool_calls?.length, 1);
  assert.ok(routed.content.length && Array.isArray(routed.content));
  assert.deepEqual((routed.content as Array<{ type: string }>).map((block) => block.type).filter((type) => type !== 'tool_call'), ['reasoning']);
});

test('Entry routing accepts a tool call whose provider omitted the id', async () => {
  const { graph, seen, requests } = routingScript([new AIMessage({
    content: '', tool_calls: [{ id: undefined, name: PLAN_REQUEST_TOOL_NAME, args: { goal: '截图所有页面' } }],
  })]);
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage('其他截图也截下来')]), invokeConfig());
  assert.equal(seen.length, 1);
  assert.deepEqual(requests, ['截图所有页面']);
});

for (const name of ['continue', 'plan_request', 'delegate_once']) {
  test(`Entry retains a failed ${name} pair for retry only within its own run`, async () => {
    // No unfinished plan for continue. The other two routes require an argument.
    const { graph, seen, requests } = routingScript([
      new AIMessage({ content: '', tool_calls: [{ name, id: 'attempt', args: {} }] }),
      new AIMessage('Which document?'), new AIMessage('Understood.'),
    ]);
    const input = buildOrchestratorRunInput([new HumanMessage('Please check.')]);
    const output = await graph.invoke(input, invokeConfig());
    const [human, call, receipt, reply] = output.messages;
    assert.deepEqual(mainConversationMessages(output.messages), [human, reply]);
    assert.deepEqual(output.messages.filter(isEntryRoutingMessage), [call, receipt]);
    assert.ok(AIMessage.isInstance(call) && ToolMessage.isInstance(receipt));
    assert.equal(call.tool_calls?.[0].name, name);
    assert.equal(receipt.tool_call_id, call.tool_calls?.[0].id);
    assert.equal(receipt.name, name);
    assert.equal(receipt.status, 'error');
    assert.ok(receipt.text && receipt.id && call.id);
    assert.equal(getAgentMessageRunId(call), input.runId);
    assert.equal(getAgentMessageRunId(receipt), input.runId);
    await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Never mind.')]), invokeConfig());
    assert.equal(seen.length, 3);
    assert.deepEqual(seen[1].filter(isEntryRoutingMessage).map(m => m.id), [call.id, receipt.id]);
    assert.deepEqual(seen[2].filter(isEntryRoutingMessage), []);
    assert.deepEqual(queryAgentMessages(output.messages).goals('all').select().messages, []);
    assert.deepEqual(requests, []);
  });
}

test('Entry retries bound routes with the provider IDs and publishes only the successful handoff', async () => {
  const objective = 'Check the fixture.';
  const route = { name: 'delegate_once', id: 'same', args: { objective } };
  const response = new AIMessage({
    id: 'row', content: [{ type: 'tool_call', ...route }], tool_calls: [route],
    response_metadata: { output_version: 'v1' },
  });
  const { graph, seen, requests } = routingScript([
    new AIMessage({ id: 'row', content: '', tool_calls: [{ name: 'continue', id: 'same', args: {} }] }),
    new AIMessage({ id: 'row', content: '', tool_calls: [{ name: 'delegate_once', id: 'same', args: {} }] }),
    response,
  ]);
  const starts: Array<[string | undefined, string | undefined]> = [];
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]), {
    ...invokeConfig(),
    callbacks: [{
      handleToolStart(_tool, _input, _runId, _parent, _tags, _metadata, name, callId) {
        starts.push([name, callId]);
      },
    }],
  });
  // Native validation rejects the missing objective before tool start.
  assert.deepEqual(starts, [['continue', 'same'], ['delegate_once', 'same']]);
  assert.deepEqual(requests, [objective]);
  const errors = seen[2].filter(ToolMessage.isInstance);
  assert.deepEqual(errors.map(m => m.name), ['continue', 'delegate_once']);
  assert.ok(errors.every(m => isEntryRoutingMessage(m) && m.status === 'error'));
  const goals = queryAgentMessages(output.messages).goals('all').select().messages;
  assert.deepEqual(goals.map(m => m.text), [objective]);
  assert.equal(getAgentMessageRunId(goals[0]), output.runId);
  const [call, receipt] = output.messages.filter(isEntryRoutingMessage);
  assert.ok(AIMessage.isInstance(call) && ToolMessage.isInstance(receipt));
  assert.equal(receipt.name, 'delegate_once');
  assert.notEqual(receipt.status, 'error');
  assert.equal(response.id, 'row');
  assert.notEqual(call.id, response.id);
  assert.deepEqual(call.content, [{ type: 'tool_call', ...route }]);
  const attempts = [...seen[2].filter(isEntryRoutingMessage), call, receipt];
  assert.equal(new Set(attempts.map(m => m.id)).size, 6);
  for (let i = 0; i < attempts.length; i += 2) {
    const request = attempts[i], result = attempts[i + 1];
    assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(result));
    assert.equal(request.tool_calls?.[0].id, 'same');
    assert.equal(result.tool_call_id, 'same');
    assert.equal(result.name, request.tool_calls?.[0].name);
  }
});

test('empty message IDs keep the failed Entry route paired and the reply last on reload', async () => {
  const route = new AIMessage({ id: '', content: '', tool_calls: [{ name: 'continue', id: 'same', args: {} }] });
  const reply = new AIMessage({ id: '', content: 'No work pending.' });
  const { graph, seen, requests } = routingScript([route, reply]);
  const config = invokeConfig();
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Resume.')]), config);
  const messages: BaseMessage[] = (await graph.getState(config)).values.messages;
  const [request, receipt, answer] = messages.slice(-3);
  assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(receipt) && AIMessage.isInstance(answer));
  assert.equal(request.tool_calls?.[0].id, 'same');
  assert.equal(receipt.tool_call_id, 'same');
  assert.equal(receipt.status, 'error');
  assert.equal(answer.text, reply.text);
  assert.ok(request.id && answer.id && request.id !== answer.id);
  assert.equal(route.id, '');
  assert.equal(reply.id, '');
  assert.equal(seen.length, 2);
  assert.deepEqual(requests, []);
});

test('cancelling an Entry tool at start does not retry the model or hand off', async () => {
  const controller = new AbortController();
  const { graph, seen, requests } = routingScript([new AIMessage({
    content: '', tool_calls: [{ name: 'delegate_once', id: 'once', args: { objective: 'Check the fixture.' } }],
  })]);
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage('Check.')]), {
    ...invokeConfig(), signal: controller.signal,
    callbacks: [{ handleToolStart() { controller.abort(new Error('Entry cancelled')); } }],
  }), () => controller.signal.aborted);
  assert.equal(seen.length, 1);
  assert.deepEqual(requests, []);
});

test('a direct Entry reply cannot replace a hidden route on reload or trigger its execution again', async () => {
  const objective = 'Check the fixture.';
  const reply = new AIMessage({ id: 'reused-row', content: 'Already checked.' });
  const { graph, seen, requests } = routingScript([
    new AIMessage({ id: reply.id, content: '', tool_calls: [{ name: 'delegate_once', id: 'once', args: { objective } }] }),
    reply,
  ]);
  const config = invokeConfig();
  const first = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]), config);
  const second = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Was it checked?')]), config);
  assert.ok(!seen[1].some(isEntryRoutingMessage));
  assert.equal(second.messages.at(-1)?.text, reply.text);
  assert.notEqual(second.messages.at(-1)?.id, 'reused-row');
  assert.equal(reply.id, 'reused-row');
  await graph.invoke(null, config);
  const saved: BaseMessage[] = (await graph.getState(config)).values.messages.filter(isEntryRoutingMessage);
  assert.deepEqual(saved.map(m => m.id), first.messages.filter(isEntryRoutingMessage).map(m => m.id));
  assert.ok(AIMessage.isInstance(saved[0]) && ToolMessage.isInstance(saved[1]));
  assert.equal(saved[0].tool_calls?.[0].id, 'once');
  assert.equal(saved[1].tool_call_id, 'once');
  assert.equal(seen.length, 2);
  assert.deepEqual(requests, [objective]);
});

test('Entry answers an unbound call locally and hands off only the corrected streamed route', async () => {
  const objective = 'Inspect the fixture.';
  const streamed = (name: string, args: Record<string, string>) => {
    const call = { id: 'reused', name, args };
    return new AIMessage({
      content: [{ type: 'tool_call', ...call }], tool_calls: [call],
      additional_kwargs: { tool_calls: [{ id: call.id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
      response_metadata: { output_version: 'v1' },
    });
  };
  const { graph, seen, requests } = routingScript([
    streamed('delegate_capability', {}),
    streamed('delegate_once', { objective }),
  ]);
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Please check.')]), invokeConfig());
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].slice(0, -2), seen[0]);
  const [attempt, feedback] = seen[1].slice(-2);
  assert.ok(AIMessage.isInstance(attempt) && ToolMessage.isInstance(feedback));
  assert.equal(feedback.tool_call_id, attempt.tool_calls?.[0].id);
  assert.equal(feedback.name, 'delegate_capability');
  assert.equal(feedback.status, 'error');
  assert.ok(feedback.text.trim());
  for (const tool of createEntryRoutingTools()) assert.ok(!feedback.text.includes(tool.description), tool.name);
  assert.deepEqual(requests, [objective]);
  assert.equal(latestGoal(output), objective);
  assert.deepEqual(output.messages.map(message => message._getType()), ['human', 'ai', 'tool', 'human', 'ai']);
  const [route, receipt] = output.messages.filter(isEntryRoutingMessage);
  assert.ok(AIMessage.isInstance(route) && ToolMessage.isInstance(receipt));
  assert.equal(receipt.name, 'delegate_once');
  assert.equal(receipt.tool_call_id, 'reused');
  assert.equal(receipt.tool_call_id, feedback.tool_call_id);
  assert.equal(route.tool_calls?.[0].id, receipt.tool_call_id);
  assert.equal(route.additional_kwargs.tool_calls?.[0].id, receipt.tool_call_id);
  assert.ok(Array.isArray(route.content));
  assert.deepEqual(route.content, [{ type: 'tool_call', name: 'delegate_once', args: { objective }, id: receipt.tool_call_id }]);
});

test('Entry keeps an unknown call and its error out of direct replies and subsequent turns', async () => {
  const { graph, seen, requests } = routingScript([
    new AIMessage({ content: '', tool_calls: [{ name: 'unbound_tool', args: {} }] }),
    new AIMessage('Which fixture?'), new AIMessage('Understood.'),
  ]);
  const turn = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), invokeConfig());
  const output = await turn('Please check.');
  const [attempt, feedback] = seen[1].slice(-2);
  assert.ok(AIMessage.isInstance(attempt) && ToolMessage.isInstance(feedback));
  assert.ok(feedback.tool_call_id);
  assert.equal(feedback.tool_call_id, attempt.tool_calls?.[0].id);
  assert.equal(feedback.name, 'unbound_tool');
  assert.equal(feedback.status, 'error');
  assert.deepEqual(output.messages.map(message => message.text), ['Please check.', 'Which fixture?']);
  await turn('Never mind.');
  assert.deepEqual(seen[2].slice(-3).map(message => message.text), ['Please check.', 'Which fixture?', 'Never mind.']);
  assert.deepEqual(requests, []);
});

test('Entry keeps a historical lookup error as data and the live correction as a distinct native pair', async () => {
  const call = { id: 'repeated-id', name: 'delegate_capability', args: {} };
  const attempt = () => new AIMessage({ content: '', tool_calls: [call] });
  const oldError = new ToolMessage({
    id: randomUUID(), name: call.name, tool_call_id: call.id, status: 'error', content: randomUUID(),
  });
  const { graph, seen } = routingScript([attempt(), new AIMessage('Which file?')]);
  const output = await graph.invoke(buildOrchestratorRunInput([
    attempt(), oldError, new HumanMessage('Please check the file.'),
  ]), invokeConfig());
  const previous = seen[0].find(message => message.id === oldError.id);
  assert.ok(AIMessage.isInstance(previous) && previous.text.includes(oldError.text));
  assert.deepEqual(previous.tool_calls, []);
  assert.deepEqual(seen[1].slice(0, -2), seen[0]);
  const [retry, feedback] = seen[1].slice(-2);
  assert.ok(AIMessage.isInstance(retry) && ToolMessage.isInstance(feedback));
  assert.equal(retry.tool_calls?.[0].name, call.name);
  assert.equal(retry.tool_calls?.[0].id, feedback.tool_call_id);
  assert.equal(feedback.tool_call_id, call.id);
  assert.deepEqual(output.messages.filter(ToolMessage.isInstance).map(m => m.id), [oldError.id]);
});

test('Entry stops after one correction for unbound calls even when the name changes', async () => {
  const { graph, seen, requests } = routingScript(['delegate_capability', 'update_plan'].map(name =>
    new AIMessage({ content: '', tool_calls: [{ name, args: {}, id: 'same' }] })));
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage('Check.')]), invokeConfig()), /update_plan/);
  assert.equal(seen.length, 2);
  assert.deepEqual(requests, []);
  const saved = await graph.getState(invokeConfig());
  assert.equal(saved.values.runTerminalError?.node, 'entryAnswer');
  assert.equal(saved.values.runPendingDelegation, null);
  assert.equal(saved.values.messages.length, 1);
});

test('Entry routing collapses a repeated identical call into one handoff', async () => {
  const call = { name: PLAN_REQUEST_TOOL_NAME, args: { goal: '截图所有页面' } };
  const { graph, seen, requests } = routingScript([new AIMessage({
    content: [{ type: 'text', text: 'routing' }, ...['a', 'b'].map(id => ({ type: 'tool_use' as const, id, name: call.name, input: call.args }))], tool_calls: [{ ...call, id: 'a' }, { ...call, id: 'b' }],
  })]);
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('其他截图也截下来')]), invokeConfig());
  assert.equal(seen.length, 1);
  assert.deepEqual(requests, ['截图所有页面']);
  const routed = output.messages.filter((message) => AIMessage.isInstance(message) && message.tool_calls?.length);
  assert.equal(routed.length, 1);
  assert.equal((routed[0] as AIMessage).tool_calls?.length, 1);
  const content = (routed[0] as AIMessage).content as Array<{ type: string; id?: string }>;
  assert.deepEqual(content.filter(block => block.type === 'tool_use').map(block => block.id), ['a']);
  assert.equal(content[0].type, 'text');
});

test('Entry routing fails on distinct calls without a repair turn', async () => {
  const call = { name: PLAN_REQUEST_TOOL_NAME, args: { goal: '截图所有页面' } };
  for (const tool_calls of [
    [{ ...call, id: 'a' }, { ...call, id: 'b', args: { goal: '只截首页' } }],
    [{ id: 'a', name: 'continue', args: {} }, { ...call, id: 'b' }],
    [{ id: 'a', name: 'delegate_capability', args: {} }, { ...call, id: 'b' }],
  ]) {
    const { graph, seen, requests } = routingScript([new AIMessage({ content: '', tool_calls })]);
    await assert.rejects(
      graph.invoke(buildOrchestratorRunInput([new HumanMessage('其他截图也截下来')]), invokeConfig()),
      /requires one tool call, got 2 distinct/,
    );
    assert.equal(seen.length, 1);
    assert.deepEqual(requests, []);
  }
});

test('Entry Answer fails on an empty reply instead of inventing one', async () => {
  const { graph, seen } = routingScript([new AIMessage({ content: ' ' })]);
  await assert.rejects(
    graph.invoke(buildOrchestratorRunInput([new HumanMessage('其他截图也截下来')]), invokeConfig()),
    /must reply or request routing/,
  );
  assert.equal(seen.length, 1);
});

test('Entry Answer leaves an ordinary reply untouched', async () => {
  const scripted = entryAnswerModel('direct');
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    runSupervisorRunner: {
      async invoke() {
        throw new Error('Supervisor must not run for a direct reply.');
      },
    },
  });

  await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage('这个方案还有更好的选择吗？')]),
    invokeConfig(),
  );

  assert.deepEqual(scripted.counts(), { boundCalls: 1, resultCalls: 0 });
});

test('root invocation context reaches direct Entry replies and final Answer without node plumbing', async () => {
  for (const mode of ['direct', 'plan'] as const) {
    const seen: BaseMessage[][] = [];
    const scripted = entryAnswerModel(mode, messages => seen.push(messages), undefined, messages => seen.push(messages));
    const graph = createOrchestratorGraph({
      models: { act: scripted.model, answer: scripted.model },
      runSupervisorRunner: { async invoke() { return { reply: 'Unavailable.' }; } },
    });
    const common = [{ id: 'host:pet', content: randomUUID() }, { id: 'host:extra', content: randomUUID() }];
    await runAgent(graph, {
      threadId,
      messages: [new HumanMessage('Handle this request.')], context: { systemPromptSections: common },
    });
    assert.equal(seen.length, 1);
    for (const messages of seen) {
      for (const section of common) assert.equal(messages[0].text.split(section.content).length - 1, 1);
    }
    seen.length = 0;
    await runAgent(graph, { threadId, messages: [new HumanMessage('No common context this time.')] });
    for (const messages of seen) {
      for (const section of common) assert.equal(messages[0].text.includes(section.content), false);
    }
  }
});

test('Entry routing goals retain validation and optional continuation semantics', () => {
  const goal = randomUUID();
  for (const routingTool of createEntryRoutingTools()) {
    const field = routingTool.name === 'delegate_once' ? 'objective' : 'goal';
    assert.deepEqual(Object.keys(routingTool.schema.shape), [field]);
    assert.deepEqual(routingTool.schema.parse({ [field]: `  ${goal}\n` }), { [field]: goal });
    assert.equal(routingTool.schema.safeParse({}).success, routingTool.name === 'continue');
    for (const value of ['', ' \n ', 7, null, goal.repeat(100)]) {
      assert.equal(routingTool.schema.safeParse({ [field]: value }).success, false);
    }
    assert.equal(routingTool.schema.safeParse({ [field]: goal, unexpected: true }).success, false);
  }
});

test('external system sections select role-aware Entry input while sharing the same tools', async t => {
  const workdir = `/tmp/${randomUUID()}`;
  const section = (id: string) => ({ id, content: randomUUID() });
  const cases: Array<{ name: string; context?: AgentRuntimeContext; scoped: boolean }> = [
    { name: 'no context', scoped: false },
    { name: 'empty context', context: {}, scoped: false },
    { name: 'empty sections', context: { systemPromptSections: [] }, scoped: false },
    { name: 'workdir only', context: { workdir }, scoped: false },
    { name: 'workdir with empty sections', context: { workdir, systemPromptSections: [] }, scoped: false },
    { name: 'anonymous caller section', context: { systemPromptSections: [section(randomUUID())] }, scoped: true },
    { name: 'PET only', context: { systemPromptSections: [section('pet:document')] }, scoped: true },
    { name: 'Channel only', context: { systemPromptSections: [section('channel:context')] }, scoped: true },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const capability = entryCapability();
    const request = randomUUID();
    const goal = randomUUID();
    const observed = observeEntryBindings(() => new AIMessage({ content: '', tool_calls: [{
      id: randomUUID(), name: PLAN_REQUEST_TOOL_NAME, args: { goal: `  ${goal}\n` },
    }] }));
    const supervisorInputs: RunSupervisorInput[] = [];
    const graph = createOrchestratorGraph({
      models: { act: observed.model, answer: observed.model }, defaultCapabilityName: capability.name,
      runSupervisorRunner: { async invoke(input) { supervisorInputs.push(input); return { reply: randomUUID() }; } },
    });
    const result = await runAgent(graph, {
      threadId,
      messages: [new HumanMessage(request)], capabilities: [capability], context: scenario.context,
    });
    assert.equal(observed.invocations.length, 1);
    const { messages, tools, options } = observed.invocations[0];
    assert.deepEqual(options, { parallel_tool_calls: false });
    assert.deepEqual(entryToolDescriptions(tools), entryToolDescriptions(createEntryRoutingTools()));
    const systems = messages.filter(message => message._getType() === 'system');
    assert.equal(systems.length, 1);
    const system = systems[0].text;
    if (scenario.scoped) {
      assert.ok(system.startsWith(buildEntryAnswerSystemPrompt(true)));
      assert.deepEqual(readCapabilityManifest(system), {
        defaultCapabilityName: capability.name,
        capabilities: [{ name: capability.name, purpose: capability.description, toolkits: [] }],
      });
    } else {
      assert.equal(system, composeSystemPrompt(new SystemMessage(buildEntryAnswerSystemPrompt(false)), scenario.context).text);
      for (const hidden of [capability.name, capability.description]) assert.equal(system.includes(hidden), false);
    }
    for (const injected of scenario.context?.systemPromptSections ?? []) {
      assert.equal(system.split(injected.content).length - 1, 1);
    }
    assert.equal(system.includes(capability.instructions.content), false);
    assert.equal(supervisorInputs.length, 1);
    assert.equal(latestGoal(supervisorInputs[0]), goal);
    assert.equal(supervisorInputs[0].mode, 'entry');
    assert.ok(supervisorInputs[0].messages.some(message => message.text === request));
    assert.ok(result.messages.some(message => ToolMessage.isInstance(message) && message.name === PLAN_REQUEST_TOOL_NAME));
    const privateFacts = [capability.description, ...(scenario.context?.systemPromptSections ?? []).map(item => item.content)];
    for (const history of [supervisorInputs[0].messages, result.messages]) {
      for (const hidden of privateFacts) assert.equal(history.some(message => message.text.includes(hidden)), false);
    }
  });
});

test('one Entry graph switches external context on, off and on without retaining summaries or changing tools', async () => {
  const capabilities = [entryCapability(), entryCapability(), entryCapability()];
  const firstSection = { id: randomUUID(), content: randomUUID() };
  const nextSection = { id: randomUUID(), content: randomUUID() };
  const contexts: Array<AgentRuntimeContext | undefined> = [
    { systemPromptSections: [firstSection] }, undefined, { systemPromptSections: [nextSection] },
  ];
  const observed = observeEntryBindings(() => new AIMessage(randomUUID()));
  const graph = createOrchestratorGraph({
    models: { act: observed.model, answer: observed.model },
    runSupervisorRunner: { async invoke() { throw new Error('Direct replies do not need Supervisor.'); } },
  });
  for (const [index, context] of contexts.entries()) {
    await runAgent(graph, { threadId, messages: [new HumanMessage(randomUUID())], context, capabilities: [capabilities[index]] });
    assert.equal(observed.invocations.length, index + 1);
    const { messages, tools } = observed.invocations[index];
    const system = messages[0].text;
    const scoped = index !== 1;
    assert.deepEqual(entryToolDescriptions(tools), entryToolDescriptions(createEntryRoutingTools()));
    if (scoped) {
      assert.deepEqual(readCapabilityManifest(system).capabilities, [{
        name: capabilities[index].name, purpose: capabilities[index].description, toolkits: [],
      }]);
    } else {
      assert.equal(system, buildEntryAnswerSystemPrompt(false));
    }
    for (const [otherIndex, capability] of capabilities.entries()) {
      assert.equal(system.includes(capability.description), scoped && otherIndex === index);
      assert.equal(system.includes(capability.instructions.content), false);
    }
    assert.equal(system.includes(firstSection.content), index === 0);
    assert.equal(system.includes(nextSection.content), index === 2);
  }
  assert.deepEqual(entryToolDescriptions(observed.invocations[0].tools), entryToolDescriptions(observed.invocations[1].tools));
  assert.deepEqual(entryToolDescriptions(observed.invocations[0].tools), entryToolDescriptions(observed.invocations[2].tools));
});

test('Entry receives identity and capability summaries before resolving the goal without persisting the summaries', async () => {
  const identity = randomUUID();
  const channel = randomUUID();
  const toolkitName = `toolkit_${randomUUID().replaceAll('-', '')}`;
  const toolkitDescription = randomUUID();
  const capability = { ...entryCapability(), uses: [toolkitName] };
  const request = randomUUID();
  const goal = randomUUID();
  const seen: BaseMessage[][] = [];
  const scripted = entryAnswerModel('plan', messages => seen.push(messages), goal);
  const supervisorInputs: RunSupervisorInput[] = [];
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    defaultCapabilityName: capability.name,
    runSupervisorRunner: { async invoke(input) { supervisorInputs.push(input); return { reply: 'Done.' }; } },
  });

  const result = await runAgent(graph, {
    threadId,
    messages: [new HumanMessage(request)],
    context: { systemPromptSections: [
      { id: 'pet:document', content: identity },
      { id: 'channel:context', content: channel },
    ] },
    capabilities: [capability],
    toolkits: [{
      name: toolkitName, description: toolkitDescription,
      tools: [{ tool: tool(() => 'unused', { name: 'read_probe', description: randomUUID(), schema: z.object({}) }) }],
    }],
  });

  assert.equal(seen.length, 1);
  const system = seen[0].filter(message => message._getType() === 'system').map(message => message.text).join('\n');
  for (const content of [identity, channel]) assert.equal(system.split(content).length - 1, 1);
  assert.deepEqual(readCapabilityManifest(system), {
    defaultCapabilityName: capability.name,
    capabilities: [{ name: capability.name, purpose: capability.description, toolkits: [{ name: toolkitName, description: toolkitDescription }] }],
  });
  assert.equal(seen[0].some(message => message.text.includes(capability.instructions.content)), false);
  assert.equal(latestGoal(supervisorInputs[0]), goal);
  assert.ok(supervisorInputs[0].messages.some(message => message.text === request));
  assert.ok(result.messages.some(message => message.text === request));
  for (const messages of [supervisorInputs[0].messages, result.messages]) {
    assert.equal(messages.some(message => message.text.includes(capability.description)), false);
    assert.equal(messages.some(message => message.text.includes(toolkitDescription)), false);
  }
});

test('Entry refreshes the capability summary and applies the current allowlist on every invocation', async () => {
  const first = entryCapability();
  const second = entryCapability();
  const seen: BaseMessage[][] = [];
  const scripted = entryAnswerModel('direct', messages => seen.push(messages));
  const graph = createOrchestratorGraph({
    models: { act: scripted.model, answer: scripted.model },
    defaultCapabilityName: second.name,
    runSupervisorRunner: { async invoke() { throw new Error('Direct replies do not need Supervisor.'); } },
  });
  const invoke = (capabilities: AgentCapability[], allowedCapabilityNames?: string[]) => runAgent(graph, {
    threadId,
    messages: [new HumanMessage(randomUUID())], capabilities, allowedCapabilityNames,
    context: { systemPromptSections: [{ id: randomUUID(), content: randomUUID() }] },
  });

  await invoke([first, second], [first.name]);
  const firstInput = seen[0].map(message => message.text).join('\n');
  assert.deepEqual(readCapabilityManifest(firstInput), {
    defaultCapabilityName: undefined,
    capabilities: [{ name: first.name, purpose: first.description, toolkits: [] }],
  });
  for (const hidden of [second.name, second.description, first.instructions.content, second.instructions.content]) {
    assert.equal(firstInput.includes(hidden), false);
  }

  const updated = { ...second, description: randomUUID() };
  await invoke([updated]);
  const secondInput = seen[1].map(message => message.text).join('\n');
  assert.deepEqual(readCapabilityManifest(secondInput), {
    defaultCapabilityName: updated.name,
    capabilities: [{ name: updated.name, purpose: updated.description, toolkits: [] }],
  });
  for (const stale of [first.name, first.description, second.description, updated.instructions.content]) {
    assert.equal(secondInput.includes(stale), false);
  }

  await invoke([first, second], []);
  const emptyInput = seen[2].map(message => message.text).join('\n');
  assert.deepEqual(readCapabilityManifest(emptyInput), { defaultCapabilityName: undefined, capabilities: [] });
  for (const hidden of [first.name, first.description, second.name, second.description]) {
    assert.equal(emptyInput.includes(hidden), false);
  }
});


for (const { status, hasExternalContext } of (['empty', 'completed', 'superseded'] as const)
  .flatMap(status => [false, true].map(hasExternalContext => ({ status, hasExternalContext })))) {
  test(`Entry retires the ${status} plan and rejects continue with external context ${hasExternalContext}`, async () => {
    const workQueue = { idPrefix: 'trip', items: status === 'empty' ? [] : [
      { id: 'trip-1', capability: 'general', objective: 'Plan the trip.', status },
    ] };
    let turns = 0;
    const model = { bindTools: (tools: Array<{ name: string }>) => {
      assert.deepEqual(tools.map(tool => tool.name), ['plan_request', 'continue', 'delegate_once']);
      return { invoke: async (messages: BaseMessage[]) => {
        assert.deepEqual(readSnapshot(messages[1].text), { origin: 'none', goal: null, plan: [] });
        if (++turns === 1) return new AIMessage({ content: '', tool_calls: [{ name: 'continue', id: 'invalid-continue', args: {} }] });
        assert.ok(messages.some(message => ToolMessage.isInstance(message) && message.name === 'continue' && message.status === 'error'));
        return new AIMessage('请说明接下来要完成的目标。');
      } };
    } } as unknown as BaseChatModel;
    const graph = createOrchestratorGraph({ models: { act: model, answer: model }, runSupervisorRunner: {
      invoke: async () => { throw new Error('Invalid continue must not hand off to Supervisor.'); },
    } });
    const output = await graph.invoke({ ...buildOrchestratorRunInput([new HumanMessage('继续。')]),
      workQueue, workQueueRunId: 'previous' }, {
      ...invokeConfig(),
      ...(hasExternalContext ? { context: { workdir: null, systemPromptSections: [{ id: randomUUID(), content: randomUUID() }] } } : {}),
    });
    assert.equal(turns, 2);
    assert.equal(output.workQueue, null);
    assert.equal(output.workQueueRunId, null);
    assert.equal(output.runIterationCount, 0);
  });
}

test('snapshot origin separates no plan from a run that owns one and a run that inherited it', () => {
  const workQueue = { idPrefix: 'trip', items: [
    { id: 'trip-1', capability: 'general', objective: 'Inspect.', status: 'pending' as const },
  ] };
  const snapshot = (workQueueRunId: string | null) =>
    entryPlanMessage({ runId: 'r1', workQueueRunId, workQueue: workQueueRunId ? workQueue : null }).text;

  assert.equal(readSnapshot(snapshot(null)).origin, 'none');
  assert.equal(readSnapshot(snapshot('r1')).origin, 'current_run');
  assert.equal(readSnapshot(snapshot('r0')).origin, 'previous_run');
  assert.doesNotMatch(snapshot('r0'), /trip-1/);
});
