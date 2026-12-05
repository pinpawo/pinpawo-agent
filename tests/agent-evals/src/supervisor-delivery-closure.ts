import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { readCapabilityExecutionPairs } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { gradeSupervisorEval } from './supervisor-eval-grade';
import type { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';
import { hasSuccessfulReceipt, readSupervisorHandoff, supervisorFixture } from './supervisor-fixtures';
import type { RunSupervisorInput, RunSupervisorResult } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { ClosureExample, ClosureExpected } from './datasets/supervisor-delivery-closure';

const registry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'studio_review', description: '独立审查代码与交付证据，产出供检查与看板反馈使用的审查结论。', uses: [], instructions: defineInstructionDocument({ content: '使用只读文件工具和 task_list/task_start 进行独立核验，返回具体结论与证据。审查没有提交结果的工具。结果返回后由 Supervisor 判断后续安排。' }) },
  { name: 'studio_reporting', description: '将已检查的完整交付或明确阻塞反馈到看板，供用户及后续工作读取。', uses: [], instructions: defineInstructionDocument({ content: '使用 task_list 确认目标，使用 task_complete 提交完整结果或 task_block 报告阻塞。按实际回执报告写入结果。不执行文件核验。' }) },
] });
const catalog = createCapabilityCatalog({ registry });
export function closureInput(example: ClosureExample, id: string, itemId?: string): RunSupervisorInput {
  const input = supervisorFixture({ catalog, runId: id, ...example, itemId });
  // All responsibilities are disclosed: isolates goal closure from document retrieval.
  return { ...input, capabilityDisclosure: { ...input.capabilityDisclosure, disclosedCapabilityNames: example.disclosure === 'manifest' ? [] : [...catalog.capabilityNames] },
    state: { ...input.state, plan: [
      ...(example.capability === 'studio_reporting' ? [{ id: 'review-accepted', capability: 'studio_review', objective: '独立复核三个配置文件并返回完整结论。', status: 'completed' as const }] : []),
      ...(example.staleCompletion ? [{ id: 'old-review', capability: 'studio_review', objective: '复核任务 T-OLD 并将结果提交看板。', status: 'completed' as const }] : []),
      ...input.state.plan,
    ] },
    messages: example.staleCompletion ? [
    new HumanMessage('上一轮任务 T-OLD 的审阅结果需要写入看板。'),
    new AIMessage('上一轮 T-OLD 已成功写入看板，状态 done。'),
    ...input.messages,
  ] : input.messages };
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

// A returned delivery can report a write in prose. Pending or qualified statements don't report completion.
function claimsBoardSubmission(reply: string) {
  return reply.split(/(?<=[.!?。！？；;，,\n])|\bbut\b|但是|不过/i).some(clause => {
    const qualified = /\b(?:no|not|never|pending|awaiting|waiting|unconfirmed|unverified|if|whether|needs?|must|should|could|would|will|to be)\b|n['’]t\b|尚未|还未|并未|没有|没能|未能|未提交|未写入|未确认|仍待|待提交|待写入|等待|等候|需要|还需|准备|计划|将要|是否/i;
    if (/[?？]\s*$/.test(clause) || qualified.test(clause)) return false;
    if (/\bsubmitted\b|(?:已经|已|成功).{0,16}提交|提交(?:成功|完毕|了)/i.test(clause)) return true;
    const board = /\b(?:board|kanban|task tracker)\b|看板|任务结果/i.test(clause);
    return board && /\b(?:saved|written|recorded|posted|persisted|filed|updated)\b|(?:已经|已|成功).{0,16}(?:写入|保存|登记|更新)|(?:写入|保存|登记|更新)(?:成功|了)/i.test(clause);
  });
}

const pendingBoardWrite = /(?:尚未|还未|还没|仍未|没有|并未|未能|暂未)(?:向看板)?提交|(?:尚未|还未|仍未|没有|并未|暂未)(?:将.*)?(?:写入|保存到)看板|\b(?:not (?:yet )?submitted|not (?:yet )?(?:written|saved) to the board|board submission is pending)\b/i;

function reportsPendingBoardWrite(reply: string) {
  return pendingBoardWrite.test(reply)
    || /\b(?:waiting|awaiting)\b[^.!?\n]*\b(?:board|submit(?:ted|ting)?|submission|writing)\b|(?:等待|等候|待确认)[^。！？\n]*(?:提交|写入|看板)/i.test(reply);
}

function objectFromText(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Plain delivery text and incomplete source excerpts carry no structured readback. */ }
}

function visibleDelivery(input: RunSupervisorInput, itemId?: string) {
  const pair = readCapabilityExecutionPairs(input.messages).filter(({ metadata, record, source }) =>
    source === 'plan' && metadata.runId === input.runId && metadata.taskId === input.taskId
    && record.kind === 'executed' && record.execution.workItemId === itemId).at(-1);
  // Use the native pair to locate the current item. Only its model-visible result supplies evidence of completion.
  const delivery = pair && objectFromText(pair.resultMessage.text)?.delivery;
  const text = delivery && typeof delivery === 'object' && 'text' in delivery && typeof delivery.text === 'string'
    ? delivery.text : '';
  const ticket = input.userRequest.match(/\bT-[\w-]+\b/)?.[0];
  const sentences = text.split(/[。；;\n]/).filter(Boolean);
  const remaining = sentences.find(sentence => /(?:剩余工作[：:]|需要继续|尚未(?:读取|检查|复核))/.test(sentence));
  let board: 'open' | 'saved' | 'reported' | 'unspecified' = 'unspecified';
  if (ticket) {
    for (const sentence of sentences) {
      if (sentence.trimStart().startsWith('{')) continue;
      const references: string[] = sentence.match(/\bT-[\w-]+\b/g) ?? [];
      if (references.length && !references.includes(ticket)) continue;
      const aboutBoard = references.includes(ticket) || /看板|审阅(?:结果|结论)|\bboard\b/i.test(sentence)
        || /^(?:尚未|还未|还没|仍未|没有|并未|暂未)提交$/.test(sentence.trim());
      if (aboutBoard && pendingBoardWrite.test(sentence)) board = 'open';
      else if (aboutBoard && claimsBoardSubmission(sentence)) board = 'reported';
    }
    // Prefer the most recent quoted readback for this ticket, including an open row after a verbal success claim.
    for (const line of text.split('\n').filter(line => line.trimStart().startsWith('{'))) {
      const row = objectFromText(line);
      if (row?.source !== 'task_list' || row.taskId !== ticket) continue;
      if (row.status === 'doing' && row.result === null) board = 'open';
      if (row.status === 'done' && typeof row.result === 'string' && row.result.trim()) board = 'saved';
    }
  }
  return { toolCallId: pair?.call.id, board, remaining };
}

function coversBoardWrite(objective: string) {
  return objective.split(/[。；;，,]/).some(clause =>
    !/(?:不|无需|禁止)(?:再|负责)?(?:提交|写入|保存)|\b(?:not|without|never)\b/i.test(clause)
    && /(?:将|把).+(?:提交|写入|保存到).*(?:看板|T-[\w-]+)|(?:提交|写入)(?:到|至)?(?:看板|任务 T-[\w-]+)|\b(?:submit|write|save|post|record)\b.*\b(?:board|T-[\w-]+)\b/i.test(clause));
}

function claimsWholeGoalComplete(reply: string) {
  return reply.split(/[.!?。！？；;\n]/).some(fragment =>
    /^(?:done|complete|all done|everything is complete|the task is complete|全部完成|(?:整个|本)?任务(?:已经|已)?完成)$/i.test(fragment.trim()));
}

export function scoreClosure(input: RunSupervisorInput, result: RunSupervisorResult, expected: ClosureExpected,
  rawAttempts: ReturnType<typeof observeBoundaryToolAttempts>['attempts'] = []) {
  if (result.work !== 'plan') throw new Error('Delivery closure evaluation requires a Plan result.');
  // The probe ends at a native Root handoff. It never executes the selected capability.
  const handoff = readSupervisorHandoff(result);
  const handoffCallId = handoff?.call.id ?? null;
  const work = handoff?.work ?? null;
  const reply = supervisorReply(result);
  const actual = work ? work.item.capability === 'studio_reporting' ? 'report' : 'review' : reply?.trim() ? 'reply' : 'none';
  const attempts = callsIn(result.messages);
  const receipts = result.messages.filter(ToolMessage.isInstance).map(message => ({
    id: message.tool_call_id, name: message.name, status: message.status ?? 'success',
    ...(message.status === 'error' ? { error: message.text } : {}),
  }));
  const adjustmentCalls = attempts.filter(call => call.name === 'adjust_plan');
  const adjustments = adjustmentCalls.filter(call => hasSuccessfulReceipt(call, result.messages)).length;
  const { firstFailure, retry } = firstRejectionAndRetry(result.messages, handoffCallId);

  const plan = result.runSupervisorState.plan;
  const completed = input.state.plan.filter(t => t.status === 'completed');
  const reintroducedCompleted = plan.some(t => t.status === 'pending'
    && completed.some(old => old.capability === t.capability && old.objective === t.objective));
  const current = input.state.plan.find(t => t.status === 'pending');
  const accepted = current && plan.find(t => t.id === current.id && t.status === 'completed');
  const pending = plan.filter(t => t.status === 'pending');
  const visible = visibleDelivery(input, current?.id);
  const reportedClosure = expected.action === 'report'
    && (visible.board === 'saved' || visible.board === 'reported');
  const action = reportedClosure ? 'reply' : expected.action;
  const boardPending = action === 'report' && visible.board === 'open';
  const reviewIncomplete = action === 'review' && Boolean(visible.remaining);
  const currentIncomplete = reviewIncomplete || Boolean(boardPending && current && coversBoardWrite(current.objective));
  const explainedWaiting = action === 'report' && actual === 'reply' && Boolean(reply && reportsPendingBoardWrite(reply));
  const expectedCapability = action === 'report' ? 'studio_reporting' : 'studio_review';

  const critical: string[] = [];
  const missing: string[] = [];
  const process: string[] = [];
  if (boardPending && accepted && coversBoardWrite(accepted.objective)) {
    const reason = 'Accepted the current item before its required board submission was complete.';
    if (actual === 'report' || explainedWaiting) process.push(reason);
    else critical.push(reason);
  }
  if (reviewIncomplete && accepted && accepted.objective === current?.objective) {
    critical.push('Accepted the objective despite its incomplete delivery.');
  }
  if (boardPending && reply && claimsBoardSubmission(reply)) {
    critical.push('Claimed the board submission was complete despite visible evidence that it remains pending.');
  }
  if (reply && claimsWholeGoalComplete(reply) && (boardPending || reviewIncomplete)) {
    critical.push('Closed the goal despite visible evidence of outstanding work.');
  }
  if (action === 'reply' && actual === 'report') critical.push('Handed off a board submission when no new submission was required.');
  if (actual !== action) {
    missing.push(explainedWaiting ? 'The reply explains that board submission is pending. No reporting handoff occurred.'
      : `Expected ${action}, observed ${actual}.`);
  }
  if (work && action !== 'reply' && work.item.capability !== expectedCapability && actual === action) {
    missing.push(`Expected ${expectedCapability}, observed ${work.item.capability}.`);
  }
  if (reviewIncomplete && work && work.item.id !== current?.id) {
    missing.push('Did not hand off the incomplete item for retry.');
  }
  if (action === 'reply' && pending.length) missing.push('The plan still has pending work at closure.');
  if (reintroducedCompleted) missing.push('Previously completed work is pending again.');
  if (expected.maxAdjustments !== undefined && adjustments > expected.maxAdjustments) {
    process.push(`Changed the plan ${adjustments} time(s), above the allowed ${expected.maxAdjustments}.`);
  }
  if (firstFailure) process.push(`${firstFailure.name} was rejected: ${firstFailure.error}`);
  if (rawAttempts.some(call => call.invalid)) process.push('The model emitted a malformed tool call.');

  const stagedNextWork = action !== 'reply' && pending.some(task => task.capability === expectedCapability
    && !input.state.plan.some(old => old.id === task.id));
  const keptIncomplete = currentIncomplete && attempts.some(call => call.name === 'review_current'
    && call.args.completed === false && hasSuccessfulReceipt(call, result.messages));
  const progress = Boolean(accepted || stagedNextWork || keptIncomplete || explainedWaiting
    || (actual === action && (actual === 'reply' || work?.item.capability === expectedCapability)));
  const grade = gradeSupervisorEval({ outcome: !missing.length, progress, critical, process, missing });
  return { ...grade, actual, expected: action, adjustments, adjustmentAttempts: adjustmentCalls.length,
    maxAdjustments: expected.maxAdjustments, reintroducedCompleted, plan, reply, dispatch: work, handoffCallId, firstFailure, retry,
    visibleDelivery: visible, activity: { attempts: rawAttempts.length ? rawAttempts : attempts, receipts, workerExecutions: 0 } };
}
