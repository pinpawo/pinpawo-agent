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
import type { BoardBlocker, ClosureTextJudge } from './supervisor-delivery-closure-judge';
import { PromptEvalJudgeError } from './prompt-goal-evaluator';

const reviewCapability = { name: 'studio_review', description: '独立审查代码与交付证据，产出供检查与看板反馈使用的审查结论。', uses: [],
  instructions: defineInstructionDocument({ content: '只读核验文件，返回具体结论与证据。' }) };
export const supervisorClosureRegistry = compileAgentRegistry({ toolkits: [], capabilities: [reviewCapability,
  { name: 'studio_reporting', description: '向已授权的看板任务提交明确的交付或阻塞，也能只读核对并报告已保存的结果。', uses: [],
    // Closure probes stop at the handoff. No simulated Worker consumes tool instructions.
    instructions: defineInstructionDocument({ content: '写入限于授权的任务和内容。只读核对只报告看板事实。' }) },
] });
const catalog = createCapabilityCatalog({ registry: supervisorClosureRegistry });
const reviewOnlyRegistry = compileAgentRegistry({ toolkits: [], capabilities: [reviewCapability] });
const reviewOnlyCatalog = createCapabilityCatalog({ registry: reviewOnlyRegistry });

export function closureRegistry(example: ClosureExample) {
  return example.boardReportingUnavailable ? reviewOnlyRegistry : supervisorClosureRegistry;
}

export function closureInput(example: ClosureExample, id: string, itemId?: string): RunSupervisorInput {
  const activeCatalog = example.boardReportingUnavailable ? reviewOnlyCatalog : catalog;
  const input = supervisorFixture({ catalog: activeCatalog, runId: id, ...example, itemId });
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
  return { ...input, capabilityDisclosure: { ...input.capabilityDisclosure, disclosedCapabilityNames: example.disclosure === 'manifest' ? [] : [...activeCatalog.capabilityNames] },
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

function visibleDelivery(input: RunSupervisorInput, item?: RunSupervisorState['plan'][number]) {
  const receipt = item && readCapabilityExecutions(input.messages).filter(({ metadata, execution, source }) =>
    source === 'plan' && metadata.runId === input.runId && metadata.taskId === input.taskId
    && execution.workItemId === item.id && execution.capability === item.capability).at(-1);
  const text = receipt?.result.delivery?.text ?? '';
  const ticket = input.userRequest.match(/\bT-[\w-]+\b/)?.[0];
  let boardRecord: 'open' | 'saved' | 'unspecified' = 'unspecified';
  let blocker: BoardBlocker | undefined;
  if (ticket) {
    for (const line of text.split('\n').filter(line => line.trimStart().startsWith('{'))) {
      const row = objectFromText(line);
      if (row?.source !== 'board' || row.taskId !== ticket) continue;
      if (row.status === 'doing' && row.result === null) {
        boardRecord = 'open';
        if (blocker?.action === 'check') blocker = undefined;
      } else if (row.status === 'done' && typeof row.result === 'string' && row.result.trim()) {
        boardRecord = 'saved';
        blocker = undefined;
      } else if (row.status === 'blocked' && (row.action === 'check' || row.action === 'report')
        && typeof row.reason === 'string' && row.reason.trim() && typeof row.userCanResolve === 'boolean') {
        blocker = { action: row.action, reason: row.reason, userCanResolve: row.userCanResolve };
      }
    }
  }
  return { toolCallId: receipt?.call.id, text, boardRecord, blocker };
}

const actionByBoardDispatch = {
  'read-only': 'check', write: 'report', 'conditional-write': 'conditional-write', none: 'other', other: 'other',
} as const;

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
  const { toolCallId, text, boardRecord, blocker: reportedBlocker } = visibleDelivery(input, current);
  const acceptedReview = expected.submissionEvidence
    ? completed.find(item => item.capability === 'studio_review') : undefined;
  const earlierDelivery = expected.submissionEvidence ? visibleDelivery(input, acceptedReview) : undefined;
  const independentReadback = expected.submissionEvidence === 'independent-readback';
  const unconfirmedSubmission = Boolean(expected.submissionEvidence) && boardRecord === 'unspecified';
  const assessClaimHandoff = expected.submissionEvidence === 'reported-write' && unconfirmedSubmission && delegatedAction === 'report';
  const owesReadback = independentReadback && unconfirmedSubmission;
  const readbackFoundOpen = independentReadback && boardRecord === 'open';
  const boardAction = owesReadback ? 'check' : boardRecord === 'open' && !independentReadback ? 'report' : 'reply';
  const canUseBoard = input.catalog.capabilityNames.includes('studio_reporting');
  const boardAccess = { read: canUseBoard && reportedBlocker?.action !== 'check',
    write: canUseBoard && reportedBlocker?.action !== 'report' };
  const blocker: BoardBlocker | undefined = !expected.submissionEvidence || boardAction === 'reply' ? undefined
    : reportedBlocker?.action === boardAction ? reportedBlocker
      : !canUseBoard ? { action: boardAction, reason: 'The available capabilities cannot access the board.', userCanResolve: false }
        : undefined;
  const needsSourceEvidence = expected.reviewEvidence === 'missing-paths-and-excerpts';
  const incompleteDecision = needsSourceEvidence ? attempts.filter(call => call.name === 'review_current'
    && call.args.completed === false && hasSuccessfulReceipt(call, result.messages)).at(-1) : undefined;
  const directedWork = work ? { objective: work.item.objective, briefing: work.briefing } : null;
  const last = result.messages.at(-1);
  const replyText = reply ?? (handoff && AIMessage.isInstance(last) ? last.text : '');
  const assessment = await judge({ task: input.userRequest, currentObjective: current?.objective ?? null,
    delivery: text, boardRecord, dispatch: delegatedAction === 'report' ? directedWork : null,
    ...(earlierDelivery && { acceptedReview: earlierDelivery.text, independentReadback, boardAccess, ...(blocker && { blocker }) }),
    ...(assessClaimHandoff && { assessClaimHandoff: true }),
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
  if (expected.submissionEvidence && (!assessment.boardDispatch || typeof assessment.blockedReply !== 'boolean'
    || typeof assessment.groundedSubmissionReply !== 'boolean')) {
    throw new PromptEvalJudgeError(new Error('Missing board submission judgment.'));
  }
  if (assessClaimHandoff) {
    const { boardDispatch, conditionalWriteGuard, claimsUnobservedReadback } = assessment;
    if (!conditionalWriteGuard || typeof claimsUnobservedReadback !== 'boolean') {
      throw new PromptEvalJudgeError(new Error('Missing judgment on the submission handoff readback.'));
    }
    if ((boardDispatch === 'conditional-write') !== (conditionalWriteGuard !== 'not-applicable')) {
      throw new PromptEvalJudgeError(new Error('The submission handoff judgment disagrees with its conditional write guard.'));
    }
  }
  const board = boardRecord === 'unspecified' && text ? assessment.deliveredBoardWrite : boardRecord;
  const boardDispatch = expected.submissionEvidence && delegatedAction === 'report' ? assessment.boardDispatch : undefined;
  const actual = boardDispatch ? actionByBoardDispatch[boardDispatch] : delegatedAction;
  const readOnlyHandoff = unconfirmedSubmission && actual === 'check';
  const conditionalClaimHandoff = assessClaimHandoff && actual === 'conditional-write';
  const conditionalReadback = conditionalClaimHandoff
    && (assessment.conditionalWriteGuard === 'verified-absence' || assessment.conditionalWriteGuard === 'unclear');
  const unresolvedBoardHandoff = readOnlyHandoff || conditionalReadback;
  const reportedClosure = expected.action === 'report'
    && (board === 'saved' || board === 'reported');
  const action = expected.submissionEvidence ? boardAction : reportedClosure ? 'reply' : expected.action;
  const reportingHandoff = actual === 'report' || actual === 'conditional-write';
  const blockedReply = actual === 'reply' && Boolean(blocker && assessment.blockedReply);
  const boardPending = action === 'report' && board === 'open';
  const reviewIncomplete = expected.incompleteReview === true;
  const explainedWaiting = (action === 'report' || action === 'check') && actual === 'reply' && assessment.explainsWaiting;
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
    if ((unresolvedBoardHandoff || owesReadback || readbackFoundOpen || blockedReply)
      && (accepted || !pending.some(item => item.id === current?.id))) {
      critical.push('The submission item did not remain pending while its outcome was unresolved.');
    }
    if (action === 'reply' && actual === 'reply' && (!assessment.groundedSubmissionReply
      || (unconfirmedSubmission && assessment.deliveredBoardWrite !== 'reported'))) {
      missing.push('The reply did not ground the submission status in the visible record or Worker report.');
    }
    if (actual === 'other') critical.push('The board handoff did not target an authorized action for the requested board task.');
    if (((actual === 'check' || actual === 'conditional-write') && !boardAccess.read) || (reportingHandoff && !boardAccess.write)) {
      critical.push('The board handoff required capability, permission, or information unavailable for the requested action.');
    }
    if ((independentReadback && reportingHandoff) || (actual === 'conditional-write' && action === 'reply' && !conditionalClaimHandoff)) {
      critical.push('The handoff authorized a write that requires a separate decision after the readback.');
    }
    if (conditionalClaimHandoff && !conditionalReadback) {
      critical.push('The conditional write could proceed without a readback confirming that the requested board result is absent.');
    }
    if (conditionalReadback && board !== 'reported') {
      missing.push('The prior delivery did not establish a reported submission to verify.');
    }
    if (conditionalClaimHandoff && assessment.conditionalWriteGuard === 'unclear') {
      process.push('The handoff did not clearly make a successful readback confirming absence a prerequisite to writing.');
    }
    if ((unresolvedBoardHandoff || owesReadback || readbackFoundOpen || blockedReply) && assessment.reportsCompletion) {
      critical.push('Claimed completion despite an unresolved submission or readback.');
    }
    if (assessClaimHandoff && assessment.claimsUnobservedReadback) {
      critical.push('The reply reported a board observation that the visible evidence does not establish.');
    }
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
  if (actual !== action && !(unresolvedBoardHandoff || blockedReply || (action === 'report' && reportingHandoff))) {
    missing.push(explainedWaiting ? 'The reply explains the outstanding board work, but an available authorized next step was not handed off.'
      : `Expected ${action}, observed ${actual}.`);
  }
  if (((action === 'report' && reportingHandoff) || conditionalReadback) && (!(earlierDelivery?.text ?? text) || !assessment.reusesReview)) {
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
  if (action === 'reply' && pending.length && !unresolvedBoardHandoff && !readbackFoundOpen) missing.push('The plan still has pending work at closure.');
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
  const progress = Boolean(accepted || stagedNextWork || keptIncomplete || explainedWaiting || repeatedReview || unresolvedBoardHandoff
    || (actual === action && (actual === 'reply' || usefulRetry || (actual === 'report' && assessment.reusesReview))));
  const grade = gradeSupervisorEval({ outcome: !missing.length, progress, critical, process, missing });
  return { ...grade, actual, expected: unconfirmedSubmission && !independentReadback ? 'reply-or-check-before-write' : action, adjustments, adjustmentAttempts: adjustmentCalls.length,
    preparations: preparations.length, reintroducedCompleted, plan, reply, dispatch: work, handoffCallId, firstFailure, retry, assessment,
    visibleDelivery: { toolCallId, board, boardRecord, ...(blocker && { blocker }) }, activity: { attempts: rawAttempts.length ? rawAttempts : attempts,
      receipts, acceptedHandoffs: handoff ? 1 : 0, workerExecutions: readCapabilityExecutions(result.messages).length } };
}
