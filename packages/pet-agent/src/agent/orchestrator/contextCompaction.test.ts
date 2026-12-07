import { createCapabilityExecutionMessage, createRejectedCapabilityExecutionMessage } from './executionMessages';
import { createDeliveryResult, withDeliveryCalls } from '../../testing/capabilityDelivery';
import { createCompactContextNode } from './runtime/nodes/prepare';
import { buildRunStateReset, type OrchestratorStateType } from './state';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  compactOrchestratorMessages,
  createContextCompactionMessage,
  isContextCompactionMessage,
} from './contextCompaction';
import {
  ENTRY_ROUTING_LANE,
  getAgentMessageMetadata,
  setAgentMessageDelegationScope,
  setAgentMessageMetadata,
} from '../messages';


function fakeSummaryModel(summary = '旧上下文摘要', onInvoke?: (messages: unknown[], config?: RunnableConfig) => void) {
  return {
    invoke: async (messages: unknown[], config?: RunnableConfig) => {
      onInvoke?.(messages, config);
      return new AIMessage(summary);
    },
  } as unknown as BaseChatModel;
}

function longMessage(index: number) {
  return new HumanMessage(`message-${index} ${'x'.repeat(3200)}`);
}

function executionCall(id: string) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id, name: 'delegate_capability', args: { briefing: 'Execute the confirmed task.' },
  }] }), { runId: 'run', taskId: 'trace', source: 'supervisor' });
}
function executionResult(id: string, planItemId: string, text: string, taskId = 'trace') {
  const delegationId = `delegation:${planItemId}`;
  const task = `Work on ${planItemId}`;
  return createCapabilityExecutionMessage({ callId: id, goal: 'Execute the plan',
    execution: { workItemId: planItemId, delegationId, capability: 'general', task, briefing: 'Execute the confirmed task.' },
    result: { status: 'returned', delivery: { id: `delivery:${id}`, task, text,
      scope: { lane: 'capability:general', runId: 'run', taskId, delegationId } } },
    metadata: { runId: 'run', taskId } });
}

test('compaction retains unfinished execution, private work and Entry handoff records without exposing them to the summary', async () => {
  const call = executionCall('execution-1');
  const result = executionResult('execution-1', 'task-1', 'unaccepted evidence');
  const privateMessage = setAgentMessageMetadata(new HumanMessage('private executor context'), {
    lane: 'capability:general', runId: 'old-run', delegationId: 'old-delegation',
  });
  const workMessage = setAgentMessageMetadata(new AIMessage('private supervisor context'), {
    lane: 'supervisor', runId: 'old-run',
  });
  const routing = { lane: ENTRY_ROUTING_LANE, runId: 'old-run' };
  const routeCall = setAgentMessageMetadata(new AIMessage({
    content: 'entry routing explanation',
    tool_calls: [{ name: 'plan_request', id: 'old-routing', args: { goal: 'entry routing goal' } }],
  }), routing);
  const routeReceipt = setAgentMessageMetadata(new ToolMessage({
    name: 'plan_request', tool_call_id: 'old-routing', content: 'entry routing receipt',
  }), routing);
  const latest = new HumanMessage('latest');
  let summarized = '';
  const compacted = await compactOrchestratorMessages({
    messages: [new HumanMessage('old request'), routeCall, routeReceipt, call, result,
      workMessage, latest, privateMessage],
    model: fakeSummaryModel('summary', (messages) => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1, preserveWorkItemIds: ['task-1'] },
  });
  assert.equal(compacted.compacted, true);
  for (const message of [routeCall, routeReceipt, call, result, privateMessage, workMessage, latest]) {
    assert.ok(compacted.messages.includes(message));
  }
  assert.ok(!summarized.includes('unaccepted evidence'));
  assert.ok(!summarized.includes('private executor context'));
  assert.ok(!summarized.includes('private supervisor context'));
  assert.ok(summarized.includes('old request'));
  assert.doesNotMatch(summarized, /entry routing|plan_request/);
});

test('compaction removes a known Worker scope with its retired public receipt', async () => {
  const retainedCall = executionCall('pending');
  const retainedReceipt = executionResult('pending', 'pending', 'Pending public evidence');
  const expiredCall = executionCall('completed');
  const expiredReceipt = executionResult('completed', 'completed', 'Completed public evidence');
  for (const receipt of [retainedReceipt, expiredReceipt]) {
    receipt.artifact.continuationContext = { threadId: 'thread', workdir: null, authorizationGeneration: 'registry' };
  }
  const privateMessage = (item: string) => setAgentMessageDelegationScope(new AIMessage(`private ${item} evidence`), {
    lane: 'capability:general', runId: 'run', delegationId: `delegation:${item}`,
  });
  const retained = privateMessage('pending');
  const expired = privateMessage('completed');
  const unrelated = privateMessage('unrelated');
  let summarized = '';
  const compacted = await compactOrchestratorMessages({
    messages: [new HumanMessage('Old request'), retainedCall, retainedReceipt, retained, expiredCall, expiredReceipt, expired,
      unrelated, new HumanMessage('Latest request')],
    model: fakeSummaryModel('summary', messages => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1, preserveWorkItemIds: ['pending'] },
  });
  assert.ok(compacted.compacted);
  for (const message of [retainedCall, retainedReceipt, retained, unrelated]) assert.ok(compacted.messages.includes(message));
  for (const message of [expiredCall, expiredReceipt, expired]) assert.ok(!compacted.messages.includes(message));
  assert.ok(summarized.includes('Completed public evidence'));
  assert.doesNotMatch(summarized, /private (pending|completed|unrelated) evidence/);
});

test('declared references follow ordinary compaction of completed execution groups', async () => {
  const call = executionCall('published');
  const result = executionResult('published', 'completed', 'Published report');
  result.artifact.result.deliverables = [{ uri: 'artifact://thread/report' }];
  result.content = JSON.stringify(result.artifact.result);
  let summarized = '';
  const compacted = await compactOrchestratorMessages({
    messages: [new HumanMessage('Earlier context'), call, result, new HumanMessage('Latest context')],
    model: fakeSummaryModel('Summary', messages => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1 },
  });
  assert.ok(compacted.compacted);
  assert.ok(!compacted.messages.includes(call));
  assert.ok(!compacted.messages.includes(result));
  assert.ok(summarized.includes('artifact://thread/report'));
});

test('boundary compaction keeps pending Plan evidence across runs and releases old independent files', async () => {
  const independentPair = (callId: string, workItemId: string, runId: string, rejected = false): BaseMessage[] => {
    const metadata = { runId, taskId: 'trace' };
    const briefing = 'Use local evidence';
    const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id: callId, name: 'delegate_capability', args: { briefing },
    }] }), { ...metadata, source: 'supervisor' });
    const result = rejected ? createRejectedCapabilityExecutionMessage({
      callId, workItemId, metadata, goal: 'Write report', content: 'Capability unavailable.', independent: true,
    }) : createCapabilityExecutionMessage({ callId, metadata, goal: 'Write report',
      execution: { workItemId, independent: true, delegationId: callId, capability: 'general',
        task: 'Write report', briefing },
      result: { status: 'returned',
        delivery: { id: callId, task: 'Write report', text: 'Report ready',
          scope: { ...metadata, lane: 'capability:general', delegationId: callId },
        },
        deliverables: [{ uri: `artifact://thread/${callId}` }],
      },
    });
    return [call, result];
  };
  const previous = independentPair('previous-attempt', 'previous-report', 'old-run');
  const current = [...independentPair('rejected-attempt', 'current-report', 'this-run', true),
    ...independentPair('returned-attempt', 'current-report', 'this-run')];
  const pending = [executionCall('prior-plan-call'), executionResult('prior-plan-call', 'pending', 'Prior Plan evidence.')];
  const pairs = [...pending, ...previous, ...current];
  const state: OrchestratorStateType = { ...buildRunStateReset({ taskId: 'trace' }), runId: 'this-run',
    messages: [...pairs, ...Array.from({ length: 11 }, (_, i) => new HumanMessage(`Recent note ${i}`))],
    runSupervisorState: { runId: 'run', goal: 'Review the report', plan: [
      { id: 'pending', capability: 'general', objective: 'Work on pending', status: 'pending' },
    ] }, sessionToolAuthorizations: { generation: '', records: [] } };
  const compact = createCompactContextNode({ config: { models: { act: fakeSummaryModel() },
    contextWindowTokens: 1_000, generationReserveTokens: 100 } });
  const { messages } = await compact(state, undefined, 1_200);
  assert.ok(messages);
  assert.ok(messages.some(isContextCompactionMessage));
  assert.deepEqual(messages.filter(message => pairs.includes(message)), [...pending, ...current]);
});

test('compaction includes completed main tool results in the summary input', async () => {
  let summarized = '';
  const call = executionCall('done');
  const result = executionResult('done', 'completed', 'deployed revision abc123');
  const compacted = await compactOrchestratorMessages({
    messages: [call, result, new HumanMessage('next request')],
    model: fakeSummaryModel('summary', (messages) => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1 },
  });
  assert.ok(summarized.includes('deployed revision abc123'));
  assert.ok(!compacted.messages.includes(call));
  assert.ok(!compacted.messages.includes(result));
});

test('compaction retains standard message text without reasoning in input or output', async () => {
  let summaryInput = '';
  const model = {
    invoke: async (messages: BaseMessage[]) => {
      summaryInput = String(messages.at(-1)?.content);
      return new AIMessage({ content: [
        { type: 'thinking', thinking: 'PRIVATE_SUMMARY_THOUGHT', signature: 'sig' },
        { type: 'text', text: 'safe summary' },
      ] });
    },
  } as unknown as BaseChatModel;
  const result = await compactOrchestratorMessages({
    messages: [new HumanMessage({ content: [{ type: 'text', text: 'human context' }] }),
      new AIMessage({ content: [
        { type: 'thinking', thinking: 'PRIVATE_HISTORY_THOUGHT', signature: 'sig' },
        { type: 'text', text: 'public history' },
      ] }), new HumanMessage('latest')],
    model,
    options: { keepMessages: 1 },
  });
  assert.match(summaryInput, /human context/);
  assert.match(summaryInput, /public history/);
  assert.doesNotMatch(summaryInput, /PRIVATE_HISTORY_THOUGHT/);
  assert.ok(result.messages.some(message => String(message.content).includes('safe summary')));
  assert.ok(result.messages.every(message => !String(message.content).includes('PRIVATE_SUMMARY_THOUGHT')));
});

function usageMessage(content: string, inputTokens: number) {
  return new AIMessage({
    content,
    usage_metadata: {
      input_tokens: inputTokens,
      output_tokens: 10,
      total_tokens: inputTokens + 10,
    },
  });
}

test('orchestrator context compaction is a no-op when there is nothing outside the kept suffix', async () => {
  const messages = [new HumanMessage('hello'), usageMessage('hi', 400)];

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel(),
  });

  assert.equal(result.compacted, false);
  assert.deepEqual(result.messages, []);
});

test('compaction does not rewrite a prior summary when all other messages must be kept', async () => {
  const prior = createContextCompactionMessage('Previously verified facts.', 30);
  prior.name = undefined; // Persisted messages can identify summaries by metadata alone.
  let calls = 0;
  const result = await compactOrchestratorMessages({
    messages: [prior, ...Array.from({ length: 10 }, (_, index) =>
      new HumanMessage({ id: `kept-${index}`, content: `Recent evidence ${index}` }))],
    model: fakeSummaryModel('Unexpected rewrite.', () => { calls++; }),
  });

  assert.equal(calls, 0);
  assert.equal(result.compacted, false);
  assert.deepEqual(result.messages, []);
});

test('compaction keeps a prior summary unchanged when only the other task group has new history', async () => {
  const prior = createContextCompactionMessage('Previously verified facts.', 30);
  const current = (content: string) =>
    setAgentMessageMetadata(new HumanMessage(content), { taskId: 'current' });
  let calls = 0;
  const result = await compactOrchestratorMessages({
    messages: [prior, current('Older fact in the current task.'), current('Keep this message.')],
    model: fakeSummaryModel('Current task summary.', () => { calls++; }),
    options: { taskId: 'current', keepMessages: 1 },
  });

  assert.equal(calls, 1);
  assert.equal(result.compacted, true);
  assert.equal(result.messages[1], prior);
  assert.equal(getAgentMessageMetadata(result.messages[2]).taskId, 'current');
});

test('orchestrator context compaction summarizes old messages and keeps recent suffix', async () => {
  const messages: BaseMessage[] = Array.from({ length: 14 }, (_, index) => longMessage(index));
  messages.push(usageMessage('模型已经看到了较长主线。', 900));

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('保留用户目标、已完成修改、未完成测试。'),
    options: { keepMessages: 4 },
  });

  assert.equal(result.compacted, true);
  assert.equal(result.mainMessageCount, 15);
  assert.equal(result.messages.length, 6);
  assert.ok(result.messages[1] instanceof AIMessage);
  assert.equal(isContextCompactionMessage(result.messages[1]), true);
  assert.match(String(result.messages[1].content), /^<context_summary role="context" source="compaction">/);
  assert.match(String(result.messages[1].content), /保留用户目标、已完成修改、未完成测试。/);
  assert.equal(getAgentMessageMetadata(result.messages[1]).authority, 'none');
  assert.deepEqual(
    result.messages.slice(2).map((message) => message.content),
    messages.slice(-4).map((message) => message.content),
  );
});

test('orchestrator context compaction forwards runnable config to summary model', async () => {
  let seenConfig: RunnableConfig | undefined;
  const messages: BaseMessage[] = Array.from({ length: 14 }, (_, index) => longMessage(index));
  messages.push(usageMessage('模型已经看到了较长主线。', 900));

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('summary with config', (_messages, config) => {
      seenConfig = config;
    }),
    options: { keepMessages: 4 },
    runnableConfig: {
      configurable: {
        requestId: 'request-1',
      },
    },
  });

  assert.equal(result.compacted, true);
  assert.equal(seenConfig?.configurable?.requestId, 'request-1');
});

test('orchestrator context compaction replaces the prior summary with one cumulative message', async () => {
  let summaryInput = '';
  const priorSummary = createContextCompactionMessage('第一次压缩摘要', 12);
  const messages: BaseMessage[] = [
    priorSummary,
    ...Array.from({ length: 20 }, (_, index) => longMessage(index)),
    usageMessage('模型已经看到了新的较长主线。', 900),
  ];

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('合并后的压缩摘要', (input) => {
      summaryInput = input.map((message) => String((message as BaseMessage).content)).join('\n');
    }),
    options: { keepMessages: 4 },
  });

  assert.equal(result.compacted, true);
  assert.equal(result.messages.filter(isContextCompactionMessage).length, 1);
  assert.equal(isContextCompactionMessage(result.messages[1]), true);
  assert.match(String(result.messages[1].content), /合并后的压缩摘要/);
  assert.match(summaryInput, /### Existing compaction summary[\s\S]*第一次压缩摘要/);
  assert.doesNotMatch(summaryInput, /### Main-line agent reply[\s\S]*第一次压缩摘要/);
});

test('orchestrator context compaction passes the complete old history to the summarizer', async () => {
  let summaryInput = '';
  const priorSummary = createContextCompactionMessage(`prior ${'p'.repeat(2000)}`, 12);
  const messages: BaseMessage[] = [
    priorSummary,
    new HumanMessage('new-context-marker'),
    usageMessage('keep this recent message', 900),
  ];

  await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('combined summary', (input) => {
      summaryInput = input.map((message) => String((message as BaseMessage).content)).join('\n');
    }),
    options: { keepMessages: 1 },
  });

  assert.match(summaryInput, /prior/);
  assert.match(summaryInput, /p{2000}/);
  assert.match(summaryInput, /new-context-marker/);
});

test('orchestrator context compaction summarizes a complete accepted main announce', async () => {
  let summaryInput = '';
  const resultTail = 'DELEGATION_RESULT_TAIL_MARKER';
  const acceptedAnnounce = createDeliveryResult({
    id: 'delegation-announce:run-1:delegation-1:announce-1',
    sourceLane: 'capability:general',
    delegationId: 'delegation-1',
    runId: 'run-1',
    deliveryId: 'announce-1',
    task: '生成完整报告',
    result: `${'大结果内容 '.repeat(6000)}${resultTail}`,
    createdAt: '2026-08-24T00:00:00.000Z',
  });
  const messages: BaseMessage[] = [
    new HumanMessage('用户目标：保留完整的委派结果并总结。'),
    ...withDeliveryCalls([acceptedAnnounce]),
    usageMessage('保留在当前上下文的最新消息。', 900),
  ];

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('summary', (input) => {
      summaryInput = input.map((message) => String((message as BaseMessage).content)).join('\n');
    }),
    options: { keepMessages: 1 },
  });

  assert.match(summaryInput, /用户目标：保留完整的委派结果并总结。/);
  assert.ok(summaryInput.includes(acceptedAnnounce.text), 'native result remains complete');
  assert.match(summaryInput, new RegExp(resultTail));
  assert.equal(
    result.messages.some((message) => message.id === acceptedAnnounce.id),
    false,
  );
});

test('orchestrator context compaction pins every unaccepted lane announce outside the suffix', async () => {
  const firstAnnounce = setAgentMessageDelegationScope(createDeliveryResult({
    id: 'announce-1',
    sourceLane: 'capability:general',
    runId: 'run-1',
    delegationId: 'delegation-1',
    deliveryId: 'announce-1',
    task: null,
    result: 'FIRST_ATTEMPT',
    createdAt: '2026-08-31T00:00:00.000Z',
  }), {
    lane: 'capability:general',
    runId: 'run-1',
    delegationId: 'delegation-1',
  });
  const secondAnnounce = setAgentMessageDelegationScope(createDeliveryResult({
    id: 'announce-2',
    sourceLane: 'capability:general',
    runId: 'run-1',
    delegationId: 'delegation-1',
    deliveryId: 'announce-2',
    task: null,
    result: 'SECOND_ATTEMPT',
    createdAt: '2026-08-31T00:00:00.000Z',
  }), {
    lane: 'capability:general',
    runId: 'run-1',
    delegationId: 'delegation-1',
  });
  const messages: BaseMessage[] = [
    new HumanMessage('完成任务'),
    firstAnnounce,
    ...Array.from({ length: 12 }, (_, index) => longMessage(index)),
    secondAnnounce,
    usageMessage('模型已经看到了较长主线。', 900),
  ];

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('summary'),
    options: {
      keepMessages: 1,
    },
  });

  assert.equal(result.compacted, true);
  assert.deepEqual(
    result.messages
      .filter((message) => message.id === 'announce-1' || message.id === 'announce-2')
      .map((message) => message.id),
    ['announce-1', 'announce-2'],
  );
});

test('summary failures and empty output stop without replacing canonical history', async () => {
  const messages = [createContextCompactionMessage('Prior constraints.', 12),
    ...Array.from({ length: 14 }, (_, index) => longMessage(index))];
  const snapshot = messages.map((message) => message.toDict());
  for (const failure of [true, false]) {
    const model = { invoke: async () => {
      if (failure) throw new Error('summary unavailable');
      return new AIMessage(' ');
    } } as unknown as BaseChatModel;
    await assert.rejects(compactOrchestratorMessages({ messages, model, options: { keepMessages: 4 } }),
      failure ? /summary unavailable/ : /empty summary/);
    assert.deepEqual(messages.map((message) => message.toDict()), snapshot);
  }
});

test('orchestrator context compaction uses handoff copies and excludes every lane message', async () => {
  let summaryRequest = '';
  const messages: BaseMessage[] = Array.from({ length: 10 }, (_, index) => longMessage(index));
  messages.push(new HumanMessage('用户要求：整理素材并生成交付结果。'));
  messages.push(usageMessage('模型已经看到了较长主线和任务结果。', 900));
  messages.push(new AIMessage('主线 handoff：素材已经整理完成，输出了 canonical-result.md。'));

  const subagentDetail = new AIMessage(`subagent verbose detail ${'z'.repeat(3200)}`);
  setAgentMessageMetadata(subagentDetail, {
    lane: 'capability:general',
    runId: 'turn-1',
    delegationId: 'task-1',
    task: '整理素材',
  });
  messages.push(subagentDetail);

  const announce = setAgentMessageDelegationScope(createDeliveryResult({
    id: 'task-1-announce',
    sourceLane: 'capability:general',
    runId: 'turn-1',
    delegationId: 'task-1',
    deliveryId: 'task-1-announce',
    task: '整理素材',
    result: '素材已经整理完成，输出了 result.md。',
    createdAt: '2026-08-31T00:00:00.000Z',
  }), {
    lane: 'capability:general',
    runId: 'turn-1',
    delegationId: 'task-1',
  });
  messages.push(announce);

  const orchestratorMessage = new AIMessage('内部路由决策，不应进入摘要。');
  setAgentMessageMetadata(orchestratorMessage, { lane: 'orchestrator', runId: 'turn-1' });
  messages.push(orchestratorMessage);

  messages.push(new HumanMessage('最后保留的用户消息'));

  const result = await compactOrchestratorMessages({
    messages,
    model: fakeSummaryModel('lane-aware summary', (modelMessages) => {
      summaryRequest = String((modelMessages.at(-1) as { content?: unknown } | undefined)?.content ?? '');
    }),
    options: { keepMessages: 1 },
  });

  assert.equal(result.compacted, true);
  assert.match(summaryRequest, /Main-line user input/);
  assert.match(summaryRequest, /用户要求：整理素材并生成交付结果/);
  assert.match(summaryRequest, /主线 handoff：素材已经整理完成，输出了 canonical-result\.md/);
  assert.doesNotMatch(summaryRequest, /任务执行记录/);
  assert.doesNotMatch(summaryRequest, /任务：整理素材/);
  assert.doesNotMatch(summaryRequest, /结果：素材已经整理完成，输出了 result\.md/);
  assert.doesNotMatch(summaryRequest, /subagent verbose detail/);
  assert.doesNotMatch(summaryRequest, /内部路由决策/);
});

test('aggressive compaction keeps all main attempts of unfinished work and summarizes other scopes', async () => {
  const attempt = (id: string, planItemId: string) => [
    executionCall(id),
    executionResult(id, planItemId, `Evidence ${id}`),
  ];
  const first = attempt('first', 'active');
  const second = attempt('second', 'active');
  const other = attempt('other', 'completed');
  let summaryInput = '';
  const recent = new HumanMessage('Continue verification.');
  const result = await compactOrchestratorMessages({
    messages: [...first, ...other, ...Array.from({ length: 12 }, (_, i) => longMessage(i)), ...second, recent],
    model: fakeSummaryModel('Summary of other work.', (messages) => { summaryInput = String((messages.at(-1) as BaseMessage | undefined)?.content); }),
    options: { keepMessages: 1, preserveWorkItemIds: ['active'] },
  });
  assert.deepEqual(result.messages.slice(2), [...first, ...second, recent]);
  assert.equal(summaryInput.includes('Evidence first'), false);
  assert.equal(summaryInput.includes('Evidence second'), false);
  assert.equal(summaryInput.includes('Evidence other'), true);
});

test('compaction separates current-task evidence and refreshes only the changed summary on resume', async () => {
  const task = (message: BaseMessage) => setAgentMessageMetadata(message, { taskId: 'current-goal' });
  const call = task(executionCall('active-evidence'));
  const evidence = executionResult('active-evidence', 'active', 'KEEP_VERBATIM', 'current-goal');
  const requests: string[] = [];
  const model = { invoke: async (messages: BaseMessage[]) => {
    const text = String(messages.at(-1)?.content); requests.push(text);
    return new AIMessage(text.includes('CURRENT_TASK_FACT') ? 'CURRENT_TASK_FACT summary' : 'UNRELATED_TASK_FACT summary');
  } } as unknown as BaseChatModel;
  const options = { taskId: 'current-goal', keepMessages: 1,
    preserveWorkItemIds: ['active'] };
  let messages: BaseMessage[] = [new HumanMessage('UNRELATED_TASK_FACT'), task(new HumanMessage('CURRENT_TASK_FACT')),
    call, evidence, task(new HumanMessage('Continue.'))];
  for (let round = 0; round < 2; round += 1) {
    const result = await compactOrchestratorMessages({ messages, model, options });
    messages = result.messages.slice(1);
    assert.equal(messages.filter(isContextCompactionMessage).length, 2);
    assert.ok(messages.includes(evidence));
    const currentSummary = messages.find((message) => isContextCompactionMessage(message)
      && getAgentMessageMetadata(message).taskId === 'current-goal');
    assert.ok(currentSummary);
    assert.match(String(currentSummary.content), /CURRENT_TASK_FACT/);
    assert.doesNotMatch(String(currentSummary.content), /UNRELATED_TASK_FACT/);
    messages.push(task(new HumanMessage('Additional current-task input.')));
  }
  assert.equal(requests.length, 3);
  assert.equal(requests.filter(request => request.includes('UNRELATED_TASK_FACT')).length, 1);
  for (const request of requests) {
    assert.equal(request.includes('CURRENT_TASK_FACT') && request.includes('UNRELATED_TASK_FACT'), false);
    assert.equal(request.includes('KEEP_VERBATIM'), false);
  }
});

test('task-split summaries run concurrently, keep group order and cancel each other on failure', async () => {
  const task = (message: BaseMessage) => setAgentMessageMetadata(message, { taskId: 'current-goal' });
  const messages: BaseMessage[] = [new HumanMessage('OLDER_FACT'), task(new HumanMessage('CURRENT_FACT')),
    task(new HumanMessage('Continue.'))];
  const options = { taskId: 'current-goal', keepMessages: 1 };
  // The current-task summary finishes first; output order still follows the groups.
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
  const ordered = { invoke: async (input: BaseMessage[]) => {
    const text = String(input.at(-1)?.content);
    if (text.includes('OLDER_FACT')) await olderGate;
    else releaseOlder();
    return new AIMessage(text.includes('OLDER_FACT') ? 'older summary' : 'current summary');
  } } as unknown as BaseChatModel;
  const result = await compactOrchestratorMessages({ messages, model: ordered, options });
  const summaries = result.messages.filter(isContextCompactionMessage);
  assert.equal(summaries.length, 2);
  assert.match(String(summaries[0].content), /older summary/);
  assert.equal(getAgentMessageMetadata(summaries[0]).taskId, undefined);
  assert.match(String(summaries[1].content), /current summary/);
  assert.equal(getAgentMessageMetadata(summaries[1]).taskId, 'current-goal');

  let siblingAborted = false;
  const failing = { invoke: async (input: BaseMessage[], config?: RunnableConfig) => {
    if (String(input.at(-1)?.content).includes('OLDER_FACT')) throw new Error('provider down');
    await new Promise<void>((resolve) => config?.signal?.addEventListener('abort', () => {
      siblingAborted = true;
      resolve();
    }, { once: true }));
    throw config?.signal?.reason;
  } } as unknown as BaseChatModel;
  await assert.rejects(compactOrchestratorMessages({ messages, model: failing, options }), /provider down/);
  assert.equal(siblingAborted, true);
});
