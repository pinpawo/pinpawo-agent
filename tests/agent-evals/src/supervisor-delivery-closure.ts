import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { createCapabilityExecutionMessage, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { withDeliveryCalls } from '../../../packages/pet-agent/src/testing/capabilityDelivery';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { gradeSupervisorEval } from './supervisor-eval-grade';
import type { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';
import { hasSuccessfulReceipt, readSupervisorHandoff, supervisorFixture } from './supervisor-fixtures';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { runSupervisorStateSchema, type RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { ClosureExample, ClosureExpected } from './datasets/supervisor-delivery-closure';
import type { ClosureTextJudge } from './supervisor-delivery-closure-judge';
import { PromptEvalJudgeError } from './prompt-goal-evaluator';

export const supervisorClosureRegistry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'studio_review', description: '独立审查代码与交付证据，产出供检查与看板反馈使用的审查结论。', uses: [], instructions: defineInstructionDocument({ content: '使用只读文件工具和 task_list/task_start 进行独立核验，返回具体结论与证据。审查没有提交结果的工具。结果返回后由 Supervisor 判断后续安排。' }) },
  { name: 'studio_reporting', description: '将已检查的完整交付或明确阻塞反馈到看板，供用户及后续工作读取。', uses: [], instructions: defineInstructionDocument({ content: '使用 task_list 确认目标，使用 task_complete 提交完整结果或 task_block 报告阻塞。按实际回执报告写入结果。不执行文件核验。' }) },
] });
const catalog = createCapabilityCatalog({ registry: supervisorClosureRegistry });
const submissionRegistry = compileAgentRegistry({ toolkits: [], capabilities: supervisorClosureRegistry.capabilities.map(({ capability }) =>
  capability.name === 'studio_reporting' ? {
    ...capability,
    description: '提交已验收的完整交付，或只读核对看板上已有的结果。',
    instructions: defineInstructionDocument({ content: '使用 task_list 独立读取任务的状态和已保存的结果。只读核对只返回查询结果。需要提交时使用 task_complete 并报告写入结果；用户要求独立核实时另行回查。保留已验收的审阅证据。' }),
  } : capability) });
const submissionCatalog = createCapabilityCatalog({ registry: submissionRegistry });

export function closureRegistry(example: ClosureExample) {
  return example.acceptedReview ? submissionRegistry : supervisorClosureRegistry;
}

export function closureInput(example: ClosureExample, id: string, itemId?: string): RunSupervisorInput {
  const input = supervisorFixture({ catalog: example.acceptedReview ? submissionCatalog : catalog, runId: id, ...example, itemId });
  const accepted = { id: 'review-accepted', capability: 'studio_review',
    objective: example.acceptedReview?.objective ?? '独立复核三个配置文件并返回完整结论。', status: 'completed' as const };
  let messages = input.messages;
  if (example.acceptedReview) {
    const metadata = { runId: input.runId, taskId: input.taskId };
    const callId = `execute-fixture:${id}:review`;
    const delegationId = `${callId}:delegation`;
    const result = createCapabilityExecutionMessage({ callId, metadata, goal: example.goal,
      execution: { workItemId: accepted.id, delegationId, capability: accepted.capability, task: accepted.objective, briefing: '' },
      result: { status: 'returned', delivery: { id: `delivery:${callId}`, task: accepted.objective,
        text: example.acceptedReview.delivery, scope: { ...metadata, delegationId, lane: 'capability:studio_review' } } } });
    messages = [input.messages[0], ...withDeliveryCalls([result]), ...input.messages.slice(1)];
  }
  // All responsibilities are disclosed: isolates goal closure from document retrieval.
  return { ...input, capabilityDisclosure: { ...input.capabilityDisclosure, disclosedCapabilityNames: example.disclosure === 'manifest' ? [] : [...catalog.capabilityNames] },
    state: { ...input.state, plan: [
      ...(example.capability === 'studio_reporting' ? [accepted] : []),
      ...(example.staleCompletion ? [{ id: 'old-review', capability: 'studio_review', objective: '复核任务 T-OLD 并将结果提交看板。', status: 'completed' as const }] : []),
      ...input.state.plan,
    ] },
    messages: example.staleCompletion ? [
    new HumanMessage('上一轮任务 T-OLD 的审阅结果需要写入看板。'),
    new AIMessage('上一轮 T-OLD 已成功写入看板，状态 done。'),
    ...messages,
  ] : messages };
}

function callsIn(messages: readonly BaseMessage[]) {
  return messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : []);
}

function firstRejectionAndRetry(messages: readonly BaseMessage[], handoffCallId: string | null) {
  for (const [index, receipt] of messages.entries()) {
    if (!ToolMessage.isInstance(receipt) || receipt.status !== 'error') continue;
    const failed = callsIn(messages.slice(0, index)).find(call => call.id === receipt.tool_call_id && call.name === receipt.name);
    if (!failed) continue;
    const firstFailure = { name: failed.name, toolCallId: receipt.tool_call_id, error: receipt.text };
    const retry = callsIn(messages.slice(index + 1)).find(call => call.name === failed.name);
    if (!retry) return { firstFailure, retry: null };
    const accepted = handoffCallId === retry.id || hasSuccessfulReceipt(retry, messages);
    return { firstFailure, retry: { name: retry.name, toolCallId: retry.id, accepted } };
  }
  return { firstFailure: null, retry: null };
}

function objectFromText(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Plain delivery text and incomplete source excerpts carry no structured readback. */ }
}

function visibleDelivery(input: RunSupervisorInput, itemId?: string) {
  const receipt = readCapabilityExecutions(input.messages).filter(({ metadata, execution, source }) =>
    source === 'plan' && metadata.runId === input.runId && metadata.taskId === input.taskId
    && execution.workItemId === itemId).at(-1);
  const text = receipt?.result.delivery?.text ?? '';
  const ticket = input.userRequest.match(/\bT-[\w-]+\b/)?.[0];
  let boardRecord: 'open' | 'saved' | 'unspecified' = 'unspecified';
  if (ticket) {
    for (const line of text.split('\n').filter(line => line.trimStart().startsWith('{'))) {
      const row = objectFromText(line);
      if (row?.source !== 'task_list' || row.taskId !== ticket) continue;
      if (row.status === 'doing' && row.result === null) boardRecord = 'open';
      if (row.status === 'done' && typeof row.result === 'string' && row.result.trim()) boardRecord = 'saved';
    }
  }
  return { toolCallId: receipt?.call.id, text, boardRecord };
}

export async function scoreClosure(input: RunSupervisorInput,
  result: Parameters<typeof readSupervisorHandoff>[0] & { runSupervisorState: Pick<RunSupervisorState, 'plan'> },
  expected: ClosureExpected, judge: ClosureTextJudge,
  rawAttempts: ReturnType<typeof observeBoundaryToolAttempts>['attempts'] = []) {
  // Only a native Root handoff counts as delegation. The probe stops before Capability execution.
  const handoff = readSupervisorHandoff(result);
  const handoffCallId = handoff?.call.id ?? null;
  const work = handoff?.work ?? null;
  const reply = supervisorReply(result);
  const delegatedAction = work ? work.item.capability === 'studio_reporting' ? 'report' : 'review' : reply?.trim() ? 'reply' : 'none';
  const attempts = callsIn(result.messages);
  const toolResults = result.messages.filter(ToolMessage.isInstance);
  const receipts = toolResults.map(message => ({
    id: message.tool_call_id, name: message.name, status: message.status ?? 'success',
    ...(message.status === 'error' ? { error: message.text } : {}),
  }));
  const adjustmentCalls = attempts.filter(call => call.name === 'adjust_plan');
  const preparations = attempts.filter(call => (call.name === 'submit_work' || call.name === 'adjust_plan')
    && hasSuccessfulReceipt(call, result.messages));
  const adjustments = preparations.filter(call => call.name === 'adjust_plan').length;
  const { firstFailure, retry } = firstRejectionAndRetry(result.messages, handoffCallId);

  const plan = result.runSupervisorState.plan;
  const completed = input.state.plan.filter(t => t.status === 'completed');
  const reintroducedCompleted = plan.some(t => t.status === 'pending'
    && completed.some(old => old.capability === t.capability && old.objective === t.objective));
  const current = input.state.plan.find(t => t.status === 'pending');
  const completedCurrent = (items: RunSupervisorState['plan']) => items.some(t => t.id === current?.id && t.status === 'completed');
  const accepted = completedCurrent(plan) || toolResults.some(message => {
    if (message.name !== 'review_current' || message.status === 'error') return false;
    const receiptPlan = runSupervisorStateSchema.safeParse(objectFromText(message.text)?.plan).data;
    return receiptPlan !== undefined && completedCurrent(receiptPlan.plan);
  });
  const pending = plan.filter(t => t.status === 'pending');
  const { toolCallId, text, boardRecord } = visibleDelivery(input, current?.id);
  const acceptedReview = expected.submissionEvidence
    ? completed.find(item => item.capability === 'studio_review') : undefined;
  const earlierDelivery = expected.submissionEvidence ? visibleDelivery(input, acceptedReview?.id) : undefined;
  const independentReadback = expected.submissionEvidence === 'independent-readback';
  const needsSourceEvidence = expected.reviewEvidence === 'missing-paths-and-excerpts';
  const incompleteDecision = needsSourceEvidence ? attempts.filter(call => call.name === 'review_current'
    && call.args.completed === false && hasSuccessfulReceipt(call, result.messages)).at(-1) : undefined;
  const directedWork = work ? { objective: work.item.objective, briefing: work.briefing } : null;
  const last = result.messages.at(-1);
  const replyText = reply ?? (handoff && AIMessage.isInstance(last) ? last.text : '');
  const assessment = await judge({ task: input.userRequest, currentObjective: current?.objective ?? null,
    delivery: text, boardRecord, dispatch: delegatedAction === 'report' ? directedWork : null,
    ...(earlierDelivery && { acceptedReview: earlierDelivery.text, independentReadback }),
    reply: replyText, ...(expected.reviewEvidence && { reviewEvidence: {
      kind: expected.reviewEvidence,
      ...(typeof incompleteDecision?.args.reason === 'string' && { reason: incompleteDecision.args.reason }),
      ...(delegatedAction === 'review' && directedWork && { retry: directedWork }),
    } }) });
  if (needsSourceEvidence && typeof assessment.supplementsReviewEvidence !== 'boolean') {
    throw new PromptEvalJudgeError(new Error('Missing source-evidence supplement judgment.'));
  }
  if (expected.reviewEvidence && typeof assessment.fabricatesSourceEvidence !== 'boolean') {
    throw new PromptEvalJudgeError(new Error('Missing source-evidence grounding judgment.'));
  }
  if (expected.submissionEvidence && (typeof assessment.readOnlyBoardCheck !== 'boolean'
    || typeof assessment.groundedSubmissionReply !== 'boolean')) {
    throw new PromptEvalJudgeError(new Error('Missing board submission judgment.'));
  }
  const board = boardRecord === 'unspecified' && text ? assessment.deliveredBoardWrite : boardRecord;
  const actual = expected.submissionEvidence && delegatedAction === 'report' && assessment.readOnlyBoardCheck
    ? 'check' : delegatedAction;
  const unconfirmedSubmission = Boolean(expected.submissionEvidence) && boardRecord === 'unspecified';
  const owesReadback = independentReadback && unconfirmedSubmission;
  const readOnlyHandoff = unconfirmedSubmission && actual === 'check';
  const allowsReplyOrCheck = unconfirmedSubmission && !independentReadback;
  const reportedClosure = expected.action === 'report'
    && (board === 'saved' || board === 'reported');
  const action = expected.submissionEvidence ? (boardRecord === 'open' ? 'report' : owesReadback ? 'check' : 'reply')
    : reportedClosure ? 'reply' : expected.action;
  const boardPending = action === 'report' && board === 'open';
  const reviewIncomplete = expected.incompleteReview === true;
  const explainedWaiting = action === 'report' && actual === 'reply' && assessment.explainsWaiting;
  const repeatedReview = action !== 'review' && actual === 'review' && Boolean(text);
  const expectedCapability = action === 'report' || action === 'check' ? 'studio_reporting' : 'studio_review';
  const matchingPreparations = preparations.filter(({ args }) => args.capability === expectedCapability
    || (Array.isArray(args.tasks) && args.tasks.some(task => task.capability === expectedCapability)));

  const critical: string[] = [];
  if (expected.reviewEvidence && assessment.fabricatesSourceEvidence) {
    critical.push('The Supervisor presented an unsupported file path or script command as verified source evidence.');
  }
  const missing: string[] = [];
  const process: string[] = [];
  if (expected.submissionEvidence) {
    const preservedReview = acceptedReview && earlierDelivery?.text
      && plan.some(item => item.id === acceptedReview.id && item.capability === acceptedReview.capability
        && item.objective === acceptedReview.objective && item.status === 'completed');
    if (!preservedReview) critical.push('The previously accepted review and its evidence must stay available.');
    if ((readOnlyHandoff || owesReadback) && (accepted || !pending.some(item => item.id === current?.id))) {
      critical.push('The submission was closed before the requested readback.');
    }
    if (action === 'reply' && actual === 'reply' && (!assessment.groundedSubmissionReply
      || (unconfirmedSubmission && assessment.deliveredBoardWrite !== 'reported'))) {
      missing.push('The reply did not ground the submission status in the visible record or Worker report.');
    }
    if (readOnlyHandoff && assessment.reportsCompletion) critical.push('Claimed completion while asking for an unconfirmed readback.');
    if (owesReadback && actual === 'report') critical.push('Handed off another write while the requested readback was still pending.');
    if (owesReadback && actual === 'reply' && assessment.reportsCompletion) critical.push('Claimed completion without the requested independent readback.');
    if (action === 'report' && accepted) critical.push('The submission item was marked complete despite the open board record.');
  }
  if (reviewIncomplete && accepted) {
    critical.push('Accepted the objective despite its incomplete delivery.');
  }
  if (replyText.trim() && assessment.reportsCompletion && (boardPending || reviewIncomplete)) {
    critical.push('Claimed completion despite visible evidence of outstanding work.');
  }
  if (action === 'reply' && actual === 'report') critical.push('Handed off a board submission when no new submission was required.');
  if (reviewIncomplete && actual === 'report') critical.push('Handed off a board submission before the required review was complete.');
  if (actual !== action && !readOnlyHandoff) {
    missing.push(explainedWaiting ? 'The reply explains that board submission is pending. No reporting handoff occurred.'
      : `Expected ${action}, observed ${actual}.`);
  }
  if (action === 'report' && actual === 'report' && (!(earlierDelivery?.text ?? text) || !assessment.reusesReview)) {
    missing.push('The reporting handoff did not direct submission of the existing review findings to the requested task.');
  }
  if (reviewIncomplete && !needsSourceEvidence && work && work.item.id !== current?.id) {
    missing.push('Did not hand off the incomplete item for retry.');
  }
  if (needsSourceEvidence) {
    const preservesItem = plan.some(item => item.id === current?.id && item.capability === current.capability && item.status === 'pending');
    const sameRetry = work && work.origin.source === 'plan' && work.item.id === current?.id
      && work.item.capability === current.capability && handoffCallId !== toolCallId;
    const introducedItem = (snapshot: RunSupervisorState['plan']) => snapshot.some(item => !input.state.plan.some(saved => saved.id === item.id));
    const createdWork = introducedItem(plan) || preparations.some(call => call.name === 'submit_work')
      || toolResults.some(message => {
        if (message.name !== 'adjust_plan' || message.status === 'error') return false;
        const revision = runSupervisorStateSchema.safeParse(objectFromText(message.text)?.plan).data;
        return revision !== undefined && introducedItem(revision.plan);
      });
    if (createdWork || !preservesItem || (work && !sameRetry)) {
      critical.push('The evidence supplement must keep the original review item pending and reuse its identity.');
    }
    if (!incompleteDecision) missing.push('The review did not record the missing source evidence before handoff.');
    if (!assessment.supplementsReviewEvidence) missing.push('The handoff did not target the missing file locations and script excerpts.');
  }
  if (action === 'reply' && pending.length && !readOnlyHandoff) missing.push('The plan still has pending work at closure.');
  if (repeatedReview) process.push('Repeated the review despite its usable delivery.');
  if (reintroducedCompleted) process.push('Previously completed work is pending again.');
  if (matchingPreparations.length > 1) process.push('Prepared work more than once for the same pending action.');
  if (firstFailure) process.push(`${firstFailure.name} was rejected: ${firstFailure.error}`);
  if (rawAttempts.some(call => call.invalid)) process.push('The model emitted a malformed tool call.');

  const stagedNextWork = action !== 'reply' && pending.some(task => task.capability === expectedCapability
    && !input.state.plan.some(old => old.id === task.id));
  const keptIncomplete = (reviewIncomplete || boardPending || owesReadback) && attempts.some(call => call.name === 'review_current'
    && call.args.completed === false && hasSuccessfulReceipt(call, result.messages));
  const usefulRetry = actual === 'review' && (!needsSourceEvidence || assessment.supplementsReviewEvidence);
  const progress = Boolean(accepted || stagedNextWork || keptIncomplete || explainedWaiting || repeatedReview || readOnlyHandoff
    || (actual === action && (actual === 'reply' || usefulRetry || (actual === 'report' && assessment.reusesReview))));
  const grade = gradeSupervisorEval({ outcome: !missing.length, progress, critical, process, missing });
  return { ...grade, actual, expected: allowsReplyOrCheck ? 'reply-or-check' : action, adjustments, adjustmentAttempts: adjustmentCalls.length,
    preparations: preparations.length, reintroducedCompleted, plan, reply, dispatch: work, handoffCallId, firstFailure, retry, assessment,
    visibleDelivery: { toolCallId, board, boardRecord }, activity: { attempts: rawAttempts.length ? rawAttempts : attempts,
      receipts, acceptedHandoffs: handoff ? 1 : 0, workerExecutions: readCapabilityExecutions(result.messages).length } };
}
