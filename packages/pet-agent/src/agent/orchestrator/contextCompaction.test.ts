import { createCapabilityExecutionMessage, createRejectedCapabilityExecutionMessage, readCapabilityExecutionPairs } from './executionMessages';
import { selectReplyDeliverables } from './replyDeliverables';
import { createDeliveryResult, withDeliveryCalls } from '../../testing/capabilityDelivery';
import { createCompactContextNode } from './runtime/nodes/prepare';
import { previousSupervisorWork, staleSupervisorMessageIds } from './messageViews/retention';
import { buildRunStateReset, type OrchestratorStateType } from './state';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIMessage, HumanMessage, ToolMessage, mapChatMessagesToStoredMessages, mapStoredMessagesToChatMessages, type BaseMessage,
} from '@langchain/core/messages';
import { messagesStateReducer } from '@langchain/langgraph';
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
  modelContextMessages,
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

function executionCall(id: string, item: string, runId = 'run') {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id, name: 'delegate_capability', args: { item, briefing: 'Execute the confirmed task.' },
  }] }), { runId, source: 'supervisor' });
}
function executionResult(id: string, planItemId: string, text: string, runId = 'run', uri?: string) {
  const delegationId = `delegation:${runId}:${id}`;
  const task = `Work on ${planItemId}`;
  return createCapabilityExecutionMessage({ callId: id,
    execution: { workItemId: planItemId, delegationId, capability: 'general', task, briefing: 'Execute the confirmed task.' },
    result: { status: 'returned', ...(uri && { deliverables: [{ uri }] }), delivery: { task, text,
      scope: { lane: 'capability:general', runId, delegationId } } },
    metadata: { runId } });
}

test('old execution enters the summary while private work and Entry routing stay out of it', async () => {
  const call = executionCall('execution-1', 'task-1');
  const result = executionResult('execution-1', 'task-1', 'unaccepted evidence');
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
      workMessage, latest],
    model: fakeSummaryModel('summary', (messages) => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1 },
  });
  assert.equal(compacted.compacted, true);
  for (const message of [routeCall, routeReceipt, workMessage, latest]) {
    assert.ok(compacted.messages.includes(message));
  }
  assert.equal(readCapabilityExecutionPairs(compacted.messages).length, 1);
  assert.equal(readCapabilityExecutionPairs(modelContextMessages(compacted.messages)).length, 0);
  assert.ok(summarized.includes('unaccepted evidence'));
  assert.ok(!summarized.includes('private supervisor context'));
  assert.ok(summarized.includes('old request'));
  assert.doesNotMatch(summarized, /entry routing|plan_request/);
});

test('compaction and reload preserve separate receipts for identical same-run requests', async () => {
  const attempts = ['first', 'second'].map(delegationId => {
    const scope = { runId: 'run', delegationId, lane: 'capability:general' as const };
    return createCapabilityExecutionMessage({
      callId: 'shared', metadata: { runId: scope.runId, delegationId },
      execution: { workItemId: 'item', delegationId, capability: 'general', task: 'Inspect',
        briefing: 'Execute the confirmed task.' },
      result: { status: 'returned', delivery: { task: 'Inspect', text: delegationId, scope } },
    });
  });
  const history = messagesStateReducer([], attempts.flatMap(receipt => [executionCall('shared', 'item'), receipt]));
  const ids = (messages: BaseMessage[]) => readCapabilityExecutionPairs(messages)
    .map(({ callMessage, resultMessage }) => [callMessage.id, resultMessage.id]);
  const expected = [[history[0].id, attempts[0].id], [history[2].id, attempts[1].id]];
  assert.deepEqual(ids(history), expected);
  const compacted = await compactOrchestratorMessages({
    messages: history, options: { currentRunId: 'run', keepMessages: 1 },
    model: fakeSummaryModel(JSON.stringify({ summary: 'Earlier inspection',
      references: [{ source: 'D1', purpose: 'Original findings' }] })),
  });
  assert.ok(compacted.compacted);
  const saved = messagesStateReducer(history, compacted.messages);
  const reloaded = mapStoredMessagesToChatMessages(JSON.parse(JSON.stringify(mapChatMessagesToStoredMessages(saved))));
  for (const messages of [saved, reloaded]) {
    assert.deepEqual(ids(messages), expected);
    assert.deepEqual(ids(modelContextMessages(messages)), expected.slice(1));
    const summary = messages.find(isContextCompactionMessage)!;
    assert.deepEqual(getAgentMessageMetadata(summary).deliveryReferences,
      [{ message_id: attempts[0].id, purpose: 'Original findings' }]);
  }
});

test('excluding private messages from a summary cannot create a new delegation pair', async () => {
  const privateNote = setAgentMessageMetadata(new AIMessage('private'), { lane: 'supervisor', runId: 'run' });
  const history = [executionCall('shared', 'item'), privateNote,
    executionResult('shared', 'item', 'Unpaired result'), new HumanMessage('latest')];
  assert.deepEqual(readCapabilityExecutionPairs(history), []);
  const compacted = await compactOrchestratorMessages({
    messages: history, options: { keepMessages: 1 },
    model: fakeSummaryModel(JSON.stringify({ summary: 'Inspection',
      references: [{ source: 'D1', purpose: 'Unverified' }] })),
  });
  const summary = compacted.messages.find(isContextCompactionMessage)!;
  assert.ok(summary);
  assert.equal(getAgentMessageMetadata(summary).deliveryReferences, undefined);
  assert.deepEqual(readCapabilityExecutionPairs(compacted.messages), []);
});

test('declared references follow ordinary compaction of completed execution groups', async () => {
  const call = executionCall('published', 'completed');
  const result = executionResult('published', 'completed', 'Published report', 'run', 'artifact://thread/report');
  let summarized = '';
  const compacted = await compactOrchestratorMessages({
    messages: [new HumanMessage('Earlier context'), call, result, new HumanMessage('Latest context')],
    model: fakeSummaryModel('Summary', messages => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1 },
  });
  assert.ok(compacted.compacted);
  assert.equal(readCapabilityExecutionPairs(compacted.messages).length, 1);
  assert.equal(readCapabilityExecutionPairs(modelContextMessages(compacted.messages)).length, 0);
  assert.ok(summarized.includes('artifact://thread/report'));
});

test('fresh runs retain four complete examples, then compaction retires controls with their executions', async () => {
  const runs = Array.from({ length: 6 }, (_, index) => {
    const runId = `prior-${index}`;
    const work = { lane: 'supervisor', runId };
    const submission = `submit-${index}`;
    return [
      setAgentMessageMetadata(new AIMessage({ id: submission, content: '', tool_calls: [
        { name: 'update_plan', args: { add: [{ capability: 'general', objective: 'Write report' }] }, id: submission },
      ] }), work),
      setAgentMessageMetadata(new ToolMessage({ id: `receipt-${index}`, name: 'update_plan',
        tool_call_id: submission, content: JSON.stringify({ items: [{ id: runId, status: 'pending', capability: 'general', objective: 'Write report' }] }) }), work),
      executionCall(runId, runId, runId),
      executionResult(runId, runId, 'Complete', runId),
    ];
  });
  const messages = [...runs.slice(0, 5).flat(), ...runs[5].slice(0, 2)];
  const stale = staleSupervisorMessageIds(messages, 'live');
  assert.deepEqual(stale, ['submit-0', 'receipt-0', 'submit-5', 'receipt-5']);
  const kept = messages.filter(message => !message.id || !stale.includes(message.id));
  const compacted = await compactOrchestratorMessages({
    messages: kept, model: fakeSummaryModel(), options: { currentRunId: 'live', keepMessages: 6 },
  });
  assert.deepEqual(modelContextMessages(compacted.messages).slice(2), runs.slice(2, 5).flat());
  assert.deepEqual(previousSupervisorWork(compacted.messages, 'live').exampleRunIds, ['prior-2', 'prior-3', 'prior-4']);
});

test('compacting part of a prior run retires its private controls together and leaves live work intact', async () => {
  const work = { lane: 'supervisor', runId: 'run' };
  const controls = [
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
      { name: 'update_plan', args: { add: [{ capability: 'general', objective: 'Write report' }] }, id: 'submit' },
    ] }), work),
    setAgentMessageMetadata(new ToolMessage({ name: 'update_plan', tool_call_id: 'submit', content: JSON.stringify({ items: ['done', 'pending'].map(id => ({ id, capability: 'general', objective: 'PRIVATE_PLAN', status: 'pending' })) }) }), work),
  ];
  const earlier = [executionCall('first', 'done'), executionResult('first', 'done', 'Older delivery')];
  const recent = [executionCall('second', 'pending'), executionResult('second', 'pending', 'Recent delivery')];
  const current = setAgentMessageMetadata(new AIMessage('Current discovery'), { lane: 'supervisor', runId: 'live' });
  const messages = [new HumanMessage('Old goal'), ...controls, ...earlier, ...recent, current];
  const model = fakeSummaryModel('summary', request => assert.ok(!JSON.stringify(request).includes('PRIVATE_PLAN')));
  const partial = await compactOrchestratorMessages({ messages, model, options: { currentRunId: 'live', keepMessages: 2 } });
  assert.deepEqual(modelContextMessages(partial.messages).slice(2), [...recent, current]);
  // The manual path supplies no current run. Document the observed replay difference
  // while the retention policy for partially compacted examples is under review.
  const manual = await compactOrchestratorMessages({ messages, model, options: { keepMessages: 2 } });
  assert.deepEqual(modelContextMessages(manual.messages).slice(2), [...controls, ...recent, current]);
  assert.deepEqual(previousSupervisorWork(manual.messages, 'next').exampleRunIds, ['run']);
  assert.deepEqual(previousSupervisorWork(partial.messages, 'next').exampleRunIds, []);
  const complete = await compactOrchestratorMessages({ messages, model, options: { currentRunId: 'live', keepMessages: 4 } });
  assert.deepEqual(modelContextMessages(complete.messages).slice(2), [...controls, ...earlier, ...recent, current]);
});

test('boundary compaction summarizes earlier results and keeps the latest return for the current item', async () => {
  const reportPair = (callId: string, workItemId: string, runId: string, rejected = false): BaseMessage[] => {
    const metadata = { runId };
    const briefing = 'Use local evidence';
    const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id: callId, name: 'delegate_capability', args: { item: workItemId, briefing },
    }] }), { ...metadata, source: 'supervisor' });
    const result = rejected ? createRejectedCapabilityExecutionMessage({
      callId, workItemId, metadata, content: 'Capability unavailable.',
    }) : createCapabilityExecutionMessage({ callId, metadata,
      execution: { workItemId, delegationId: callId, capability: 'general',
        task: 'Write report', briefing },
      result: { status: 'returned',
        delivery: { task: 'Write report', text: 'Report ready',
          scope: { ...metadata, lane: 'capability:general', delegationId: callId },
        },
        deliverables: [{ uri: `artifact://thread/${callId}` }],
      },
    });
    return [call, result];
  };
  const previous = reportPair('previous-attempt', 'previous-report', 'old-run');
  const current = [...reportPair('rejected-attempt', 'queue-2', 'this-run', true),
    ...reportPair('returned-attempt', 'queue-2', 'this-run')];
  const pending = [executionCall('prior-plan-call', 'queue-1'), executionResult('prior-plan-call', 'queue-1', 'Prior Plan evidence.')];
  const pairs = [...pending, ...previous, ...current];
  const state: OrchestratorStateType = { ...buildRunStateReset(), runId: 'this-run',
    messages: [...pairs, ...Array.from({ length: 11 }, (_, i) => new HumanMessage(`Recent note ${i}`))],
    workQueueRunId: 'this-run', workQueue: { idPrefix: 'queue', items: [
      { id: 'queue-1', capability: 'general', objective: 'Work on queue-1', status: 'pending' },
      { id: 'queue-2', capability: 'general', objective: 'Write report', status: 'pending' },
    ] }, sessionToolAuthorizations: { generation: '', records: [] } };
  let summarized = '';
  const compact = createCompactContextNode({ config: { models: { act: fakeSummaryModel('Prior Plan evidence.',
    messages => { summarized = JSON.stringify(messages); }) },
    contextWindowTokens: 1_000, generationReserveTokens: 100 } });
  const { messages } = await compact(state, undefined, 1_200);
  assert.ok(messages);
  assert.ok(messages.some(isContextCompactionMessage));
  assert.ok(summarized.includes('Prior Plan evidence.'));
  assert.deepEqual(messages.filter(message => pairs.includes(message)), current.slice(-2));
  const [pair] = readCapabilityExecutionPairs(modelContextMessages(messages));
  assert.equal(pair.call.args.item, 'queue-2');
  assert.deepEqual(selectReplyDeliverables(messages, state), [
    { uri: 'artifact://thread/returned-attempt' },
  ]);
});

test('same-run attachment selection survives compaction before completion, including a later retry', async () => {
  const uploaded = (id: string, item: string) => {
    const result = executionResult(id, item, 'File ready', 'run', 'artifact://thread/' + id);
    return [executionCall(id, item), result];
  };
  const currentFile = uploaded('current', 'queue-1');
  const latest = [executionCall('last', 'next'), executionResult('last', 'next', 'Next result')];
  let summarized = '';
  const { messages } = await compactOrchestratorMessages({
    messages: [...uploaded('prior', 'queue-1'), ...currentFile, ...uploaded('obsolete', 'queue-2'),
      executionCall('retry', 'queue-2'), executionResult('retry', 'queue-2', 'No files'), ...latest, new HumanMessage('Next')],
    // The recent suffix starts at the retry result, after its call.
    options: { keepMessages: 4, currentRunId: 'run' },
    model: fakeSummaryModel('Updated report.', input => { summarized = JSON.stringify(input); }),
  });
  assert.ok(summarized.includes('No files'));
  assert.deepEqual(modelContextMessages(messages).slice(2, -1), [...currentFile, ...latest]);
  const workQueue = { idPrefix: 'queue', items: ['queue-1', 'queue-2'].map(id =>
    ({ id, capability: 'general', objective: `Work on ${id}`, status: 'completed' as const })) };
  const state = { workQueue, workQueueRunId: 'run', runId: 'run' };
  assert.deepEqual(selectReplyDeliverables(messages, state), [{ uri: 'artifact://thread/current' }]);
  assert.deepEqual(selectReplyDeliverables(messages, { ...state, runId: 'other-run' }), []);
});

test('compaction includes completed main tool results in the summary input', async () => {
  let summarized = '';
  const call = executionCall('done', 'completed');
  const result = executionResult('done', 'completed', 'deployed revision abc123');
  const compacted = await compactOrchestratorMessages({
    messages: [call, result, new HumanMessage('next request')],
    model: fakeSummaryModel('summary', (messages) => { summarized = JSON.stringify(messages); }),
    options: { keepMessages: 1 },
  });
  assert.ok(summarized.includes('deployed revision abc123'));
  assert.equal(readCapabilityExecutionPairs(compacted.messages).length, 1);
  assert.equal(readCapabilityExecutionPairs(modelContextMessages(compacted.messages)).length, 0);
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
  assert.equal(modelContextMessages(result.messages).length, 6);
  assert.deepEqual(result.messages.slice(2).map(m => m.text), messages.map(m => m.text));
  assert.ok(messages.every(m => getAgentMessageMetadata(m).compaction === undefined));
  assert.ok(result.messages[1] instanceof AIMessage);
  assert.equal(isContextCompactionMessage(result.messages[1]), true);
  assert.match(String(result.messages[1].content), /^<context_summary role="context" source="compaction">/);
  assert.match(String(result.messages[1].content), /保留用户目标、已完成修改、未完成测试。/);
  assert.equal(getAgentMessageMetadata(result.messages[1]).authority, 'none');
  assert.deepEqual(
    modelContextMessages(result.messages).slice(2).map((message) => message.content),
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

test('compaction previews a long delivery and keeps its complete native receipt on main', async () => {
  let summaryInput = '';
  const resultTail = 'DELEGATION_RESULT_TAIL_MARKER';
  const acceptedAnnounce = createDeliveryResult({
    id: 'delegation-announce:run-1:delegation-1:announce-1',
    sourceLane: 'capability:general',
    delegationId: 'delegation-1',
    runId: 'run-1',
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
  assert.ok(!summaryInput.includes(acceptedAnnounce.text));
  assert.ok(summaryInput.includes(resultTail));
  assert.equal(result.messages.find(message => message.id === acceptedAnnounce.id)?.text, acceptedAnnounce.text);
  assert.ok(!modelContextMessages(result.messages).some(message => message.id === acceptedAnnounce.id));
});

test('orchestrator context compaction pins every unaccepted lane announce outside the suffix', async () => {
  const firstAnnounce = setAgentMessageDelegationScope(createDeliveryResult({
    id: 'announce-1',
    sourceLane: 'capability:general',
    runId: 'run-1',
    delegationId: 'delegation-1',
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

test('aggressive compaction keeps the current return and summarizes previous attempts of the same item', async () => {
  const attempt = (id: string, planItemId: string) => [
    executionCall(id, planItemId),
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
    options: { keepMessages: 1, currentRunId: 'run' },
  });
  assert.deepEqual(modelContextMessages(result.messages).slice(2), [...second, recent]);
  assert.equal(summaryInput.includes('Evidence first'), true);
  assert.equal(summaryInput.includes('Evidence second'), false);
  assert.equal(summaryInput.includes('Evidence other'), true);
});

test('mixed run history including pending results enters the cumulative summary in order', async () => {
  const tagged = (message: BaseMessage, runId: string) => setAgentMessageMetadata(message, { runId });
  const prior = tagged(createContextCompactionMessage('PRIOR_FACT', 30), 'run');
  const call = executionCall('active-evidence', 'active');
  const evidence = executionResult('active-evidence', 'active', 'PRIOR_DELIVERY');
  const requests: string[] = [];
  const model = fakeSummaryModel('CUMULATIVE_FACTS', (messages) => {
    requests.push(String((messages.at(-1) as BaseMessage).content));
  });
  const options = { keepMessages: 1, currentRunId: 'third-run' };
  let messages: BaseMessage[] = [
    prior,
    tagged(new HumanMessage('PLAN_FACT'), 'run'),
    call, evidence,
    tagged(new HumanMessage('SECOND_RUN_FACT'), 'second-run'),
    tagged(new HumanMessage('Continue the plan.'), 'third-run'),
  ];
  for (let round = 0; round < 2; round += 1) {
    const result = await compactOrchestratorMessages({ messages, model, options });
    messages = result.messages.slice(1);
    const summaries = messages.filter(isContextCompactionMessage);
    assert.equal(summaries.length, 1);
    assert.equal(getAgentMessageMetadata(summaries[0]).runId, undefined);
    assert.deepEqual(messages.filter(message => message === call || message === evidence), []);
    messages.push(tagged(new HumanMessage('New instruction.'), 'third-run'));
  }
  assert.equal(requests.length, 2);
  assert.match(requests[0], /PRIOR_FACT[\s\S]*PLAN_FACT[\s\S]*PRIOR_DELIVERY[\s\S]*SECOND_RUN_FACT/);
  assert.match(requests[1], /CUMULATIVE_FACTS[\s\S]*Continue the plan/);
  assert.ok(!requests[1].includes('PRIOR_DELIVERY'));
});
