import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { defineInstructionDocument } from '../../../types/capability';
import { EVIDENCE_LANE, getAgentMessageLane } from '../../messages';
import { readPublishedNotes } from '../../messages/evidence';
import { isDelegationBriefingMessage, materializeDelegation } from '../delegation';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../executionMessages';
import { buildReviewCommand, readPendingInterrupt } from '../interrupt';
import { readReplyDeliverables } from '../replyDeliverables';
import { compileAgentRegistry } from '../registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../runtime/constants';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { visibleItems } from './testing';
import type { WorkQueueSnapshot } from '../../workQueue/queue';
import { readCapabilityCall } from './testingExecution';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

function delegationRequest(messages: readonly BaseMessage[], callId: string) {
  const requests = messages.filter(AIMessage.isInstance).filter(message =>
    message.tool_calls?.some(call => call.id === callId && call.name === 'delegate_capability'));
  assert.equal(requests.length, 1, `expected a unique delegate_capability request for ${callId}`);
  return requests[0];
}

class Model extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];
  readonly toolNames: string[][] = [];
  constructor(private readonly replies: AIMessage[]) { super({}); }
  _llmType() { return 'tested-supervisor'; }
  bindTools(tools: { name?: string }[]) {
    this.toolNames.push(tools.flatMap(({ name }) => name ? [name] : []));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.seen.push(messages);
    const message = this.replies.shift();
    assert.ok(message, 'unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

const work = {
  capability: 'verification',
  objective: 'Verify the current finding.',
};
const briefing = '  # Evidence to verify\n\nKeep the source format.\nReturn a single verified attachment.  ';
const request = 'Verify only the current finding.';
const supervisorTools = ['capability_details', 'delegate_capability', 'list_work', 'update_plan'];
const initial: WorkQueueSnapshot = { idPrefix: 'q', items: [] };

test('the execution budget still allows checklist edits and a reply based on the last receipt', async () => {
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: work.capability, description: 'Verification', uses: [],
    instructions: defineInstructionDocument({ content: 'Verify.' }),
  }] });
  const supervisor = new Model([
    call('update_plan', { add: [work, { ...work, objective: 'Verify a second finding.' }] }, 'add'),
    call('delegate_capability', { item: 'q-2' }, 'second'),
    call('update_plan', { complete: ['q-2'] }, 'done'),
    call('delegate_capability', { item: 'q-1' }, 'over-budget'),
    new AIMessage('Only the second verification was completed.'),
  ]);
  const executor = new Model([new AIMessage('Second verification.')]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor }, checkpoint: new MemorySaver(),
  });
  const options = { configurable: { thread_id: 'shared-work-budget', registry } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    workQueue: initial, workQueueRunId: 'prior' }, 'delegationBoundary');
  const output = await graph.invoke(null, options);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(executor.seen.length, 1);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(row => row.execution.workItemId), ['q-2']);
  assert.deepEqual(visibleItems(supervisor.seen[2]).map(item => item.status), ['pending', 'pending']);
  assert.deepEqual(output.workQueue?.items.map(item => item.status), ['pending', 'completed']);
  assert.ok(supervisor.seen.at(-1)!.some(m => ToolMessage.isInstance(m) && m.tool_call_id === 'over-budget' && m.status === 'error'));
  assert.equal(output.messages.at(-1)?.text, 'Only the second verification was completed.');
});

for (const decision of ['approve', 'reject'] as const) test(`Once: delegates the latest prepared work and settles approval with ${decision}`, async () => {
  const approve = decision === 'approve';
  let executions = 0;
  let boundaries = 0;
  const privateEvidence = 'Private verification detail 74b8.';
  const publish = tool(() => {
    executions += 1;
    return privateEvidence;
  }, { name: 'verify_finding', description: 'Verify finding', schema: z.object({}) });
  const deliverables = [{ uri: 'artifact://test/verified.txt' }];
  const registry = compileAgentRegistry({
    toolkits: [{
      name: 'reviewed', description: 'Reviewed work',
      getResult: () => ({ deliverables: executions ? deliverables : [] }),
      tools: [{ tool: publish, review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: 'Verify this finding?' },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }],
    }],
    capabilities: [
      { name: 'inspection', description: 'Inspection', uses: [], instructions: defineInstructionDocument({ content: 'Inspect.' }) },
      { name: 'verification', description: 'Verification', uses: ['reviewed'], instructions: defineInstructionDocument({ content: 'Verify.' }) },
    ],
  });
  const earlierDraft = { ...work, objective: 'Verify the preliminary finding.' };
  const saved: WorkQueueSnapshot = { ...initial, items: [{ ...earlierDraft, id: 'q-1', status: 'pending' }] };
  const submittedId = 'q-2';
  const delegationArgs = { item: submittedId, ...(approve && { briefing }) };
  const selected = { item: { id: submittedId, ...work }, briefing: delegationArgs.briefing ?? '' };
  const dispatch = call('delegate_capability', delegationArgs, 'native-once');
  const preparation = [
    call('update_plan', { add: [earlierDraft] }, 'draft'),
    call('update_plan', { update: [{ id: submittedId, ...work }] }, 'revision'),
    dispatch,
  ];
  const supervisor = new Model([...preparation, new AIMessage(approve ? 'Verified once.' : 'Not verified.')]);
  const verify = call('verify_finding', {}, 'inner-check');
  verify.content = 'Checking the reported finding.';
  const executor = new Model([verify, new AIMessage(approve ? 'Evidence verified.' : 'Verification declined.')]);
  const entry = new Model([call('delegate_once', { objective: request }, 'route')]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
  };
  const graph = createOrchestratorGraph(config);
  const opts = { configurable: { thread_id: `once-${decision}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  await graph.invoke({ ...buildOrchestratorRunInput([new HumanMessage(request)]), workQueue: saved, workQueueRunId: 'prior' }, opts);
  const paused = await graph.getState(opts);
  assert.equal(executions, 0);
  assert.equal(boundaries, 0);
  assert.deepEqual(visibleItems(supervisor.seen[0]), saved.items);
  assert.equal(supervisor.seen.length, preparation.length);
  assert.deepEqual([...supervisor.toolNames[0]].sort(), supervisorTools);
  assert.ok(!paused.values.messages.some((m: BaseMessage) => getAgentMessageLane(m) === EVIDENCE_LANE));
  assert.deepEqual(visibleItems(supervisor.seen.at(-1)!), paused.values.workQueue?.items);
  const pending = readCapabilityCall(paused.values);
  const [native] = dispatch.tool_calls!;
  assert.equal(pending.id, native.id);
  assert.equal(pending.task, selected.item.objective);
  assert.equal(pending.capability, selected.item.capability);
  assert.equal(pending.briefing, selected.briefing);
  assert.equal(pending.workItemId, submittedId);
  assert.notEqual(pending.workItemId, pending.id);
  assert.equal(executor.seen.length, 1);
  assert.ok(executor.seen[0].some(m => m.text.includes(request)));
  const workerBriefing = materializeDelegation({ task: work.objective, briefing: selected.briefing }).text;
  assert.equal(executor.seen[0].find(isDelegationBriefingMessage)?.text, workerBriefing);

  const review = readPendingInterrupt(paused);
  assert.ok(review);
  const output = await createOrchestratorGraph(config).invoke(buildReviewCommand(review, {
    interruptId: review.interruptId,
    value: { decisions: [{ reviewId: 'tool-review:verify_finding:inner-check', selectedOptionId: decision }] },
  }), opts);
  assert.equal(executions, approve ? 1 : 0);
  assert.equal(boundaries, 1);
  assert.deepEqual(output.workQueue, paused.values.workQueue);
  assert.equal(output.workQueueRunId, paused.values.workQueueRunId);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runIterationCount, 1);
  assert.equal(entry.seen.length, 1);
  const [result, extra] = readCapabilityExecutions(output.messages);
  assert.equal(extra, undefined);
  assert.equal(result.call.id, pending.id);
  assert.equal(result.execution.workItemId, submittedId);
  assert.equal(result.execution.task, pending.task);
  assert.equal(result.execution.briefing, selected.briefing);
  assert.deepEqual(result.call.args, delegationArgs);
  assert.equal(result.result.delivery?.text, approve ? 'Evidence verified.' : 'Verification declined.');
  const settledReceipt = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === pending.id);
  assert.ok(ToolMessage.isInstance(settledReceipt));
  const settled = readCapabilityExecutionRecord(settledReceipt);
  assert.equal(settled?.kind, 'executed');
  const settledRecord = { kind: 'executed', execution: result.execution, result: result.result };
  assert.deepEqual(settled, settledRecord);
  assert.equal(settledReceipt.id, result.messageId);
  assert.deepEqual(JSON.parse(settledReceipt.text), { ...result.result, message_id: result.messageId });
  const evidence = readPublishedNotes(output.messages);
  const published = output.messages.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE);
  assert.deepEqual(published.map(m => m.type), ['ai', 'tool', 'ai']);
  assert.equal(published[2].text, result.result.delivery?.text);
  assert.deepEqual(supervisor.seen.at(-1)!.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE).map(m => m.id),
    published.map(m => m.id));
  assert.deepEqual(evidence.map(row => row.kind), ['progress']);
  const [progress] = evidence;
  assert.deepEqual(progress.scope, result.result.delivery?.scope);
  if (approve) {
    assert.equal(progress.results[0].content, privateEvidence);
    assert.deepEqual(result.result.deliverables, deliverables);
  } else {
    assert.equal(progress.results[0].status, 'error');
    assert.equal(JSON.parse(progress.results[0].content).source, 'human_reject');
  }
  for (const messages of [output.messages.filter(m => getAgentMessageLane(m) !== EVIDENCE_LANE), ...supervisor.seen.slice(0, -1)]) {
    assert.equal(messages.some(message => message.text.includes(privateEvidence)
      || (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inner-check'))
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inner-check')), false);
  }
  if (approve) {
    assert.equal(executor.seen.length, 2);
    const [privateCall, privateReceipt] = executor.seen[1].filter(message =>
      (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inner-check'))
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inner-check'));
    assert.ok(AIMessage.isInstance(privateCall) && ToolMessage.isInstance(privateReceipt));
    assert.deepEqual(privateCall.tool_calls, verify.tool_calls);
    assert.deepEqual([privateReceipt.name, privateReceipt.tool_call_id, privateReceipt.text], ['verify_finding', 'inner-check', privateEvidence]);
    assert.equal(executor.seen[1].find(isDelegationBriefingMessage)?.text, workerBriefing);
    assert.equal(supervisor.seen.length, preparation.length + 1);
    assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), [...supervisorTools, 'query_agent_messages'].sort());
    const replyInput = supervisor.seen.at(-1)!;
    const replayed = delegationRequest(replyInput, pending.id);
    assert.equal(replayed.id, delegationRequest(output.messages, pending.id).id);
    assert.deepEqual(replayed.tool_calls, dispatch.tool_calls);
    const receipt = replyInput.find(message => ToolMessage.isInstance(message)
      && message.tool_call_id === pending.id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.status, 'success');
    assert.deepEqual(readCapabilityExecutionRecord(receipt), settledRecord);
    assert.equal(output.messages.at(-1)?.text, 'Verified once.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), deliverables);
  } else {
    assert.equal(supervisor.seen.length, preparation.length + 1);
    assert.equal(JSON.parse(executor.seen[1].at(-1)!.text).source, 'human_reject');
    assert.equal(output.messages.at(-1)?.text, 'Not verified.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), []);
  }
});

for (const resume of ['missing-delivery', 'capability-unavailable'] as const) test(`Once: ${resume} preserves the selected item and returns a paired receipt`, async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: 'verification', description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const submittedId = 'q-1';
  const delegationArgs = { item: submittedId, ...(resume === 'capability-unavailable' && { briefing: 'Verify the finding against the prior report.' }) };
  const selected = { item: { id: submittedId, ...work }, briefing: delegationArgs.briefing ?? '' };
  const dispatch = call('delegate_capability', delegationArgs, 'once-failure');
  const reasoning = { type: 'reasoning' as const, reasoning: 'Check the exact finding.' };
  const [native] = dispatch.tool_calls!;
  const providerDispatch = new AIMessage({
    ...dispatch,
    content: [reasoning, { ...native, type: 'tool_call' }],
    response_metadata: { output_version: 'v1' },
  });
  const supervisor = new Model([
    call('update_plan', { add: [work] }, 'submit'),
    providerDispatch,
    new AIMessage({ content: 'Could not verify this finding.',
      additional_kwargs: { deliverables: [{ uri: 'artifact://invented/result.txt' }] } }),
  ]);
  const executor = new Model(resume === 'missing-delivery' ? [new AIMessage('')] : []);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
  });
  let boundaries = 0;
  const options = { configurable: { thread_id: resume, registry, onDelegationComplete: () => { boundaries++; } } };
  await graph.updateState(options, { ...input,
    workQueue: initial, workQueueRunId: 'prior' }, 'delegationBoundary');
  await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const dispatched = await graph.getState(options);
  assert.deepEqual(dispatched.values.workQueue?.items, [{ ...selected.item, status: 'pending' }]);
  assert.deepEqual(dispatched.values.runPendingDelegation, {
    ...selected, runId: input.runId, toolCallId: 'once-failure',
  });
  assert.deepEqual(delegationRequest(dispatched.values.messages, 'once-failure').tool_calls, dispatch.tool_calls);
  assert.deepEqual(dispatched.next, ['capability']);
  const output = await graph.invoke(null, resume === 'capability-unavailable'
    ? { configurable: { ...options.configurable, allowedCapabilityNames: [] } }
    : options);

  assert.deepEqual(output.workQueue, dispatched.values.workQueue);
  assert.equal(output.workQueueRunId, dispatched.values.workQueueRunId);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runIterationCount, 1);
  assert.equal(output.runTerminalError, null);
  assert.equal(executor.seen.length, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(boundaries, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(supervisor.seen.length, 3);
  assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
  assert.ok(!output.messages.some(m => getAgentMessageLane(m) === EVIDENCE_LANE));
  const replyInput = supervisor.seen[2];
  const canonical = delegationRequest(output.messages, 'once-failure');
  const replayed = delegationRequest(replyInput, 'once-failure');
  assert.equal(replayed.id, canonical.id);
  assert.deepEqual(replayed.tool_calls, dispatch.tool_calls);
  assert.deepEqual(replayed.contentBlocks, [reasoning, { ...native, type: 'tool_call' }]);
  const serialized = replayed.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.tool_calls, dispatch.tool_calls);
  assert.deepEqual(canonical.tool_calls?.[0]?.args, delegationArgs);
  const response = replyInput.find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.tool_call_id === 'once-failure');
  assert.ok(response);
  const canonicalResponse = output.messages.find((message: BaseMessage) => ToolMessage.isInstance(message)
    && message.tool_call_id === response.tool_call_id);
  assert.ok(ToolMessage.isInstance(canonicalResponse));
  assert.equal(response.id, canonicalResponse.id);
  assert.deepEqual(response.artifact, canonicalResponse.artifact);
  assert.equal(response.status, resume === 'missing-delivery' ? 'success' : 'error');
  const record = readCapabilityExecutionRecord(response);
  assert.ok(record);
  assert.equal(record.kind, resume === 'missing-delivery' ? 'executed' : 'rejected');
  if (record.kind === 'executed') {
    assert.equal(record.execution.workItemId, submittedId);
    assert.equal(record.execution.briefing, selected.briefing);
    assert.deepEqual(record.result, { status: 'returned', delivery: null });
  } else {
    assert.deepEqual(record, { kind: 'rejected', workItemId: submittedId });
  }
  const reply = output.messages.at(-1);
  assert.equal(reply?.text, 'Could not verify this finding.');
  assert.deepEqual(readReplyDeliverables(reply), []);
});
