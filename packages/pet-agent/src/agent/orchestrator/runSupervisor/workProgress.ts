import { isDeepStrictEqual } from 'node:util';
import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { toolProtocolSafeMessages } from '../../messages';
import { readCapabilityExecutionPairs } from '../executionMessages';
import type { RunSupervisorState } from './state';

type ItemDescription = { capability: string; objective: string };

type WorkProgress = {
  total: number;
  accepted: number;
  executed: number;
  awaitingAcceptance: number;
  current: (ItemDescription & { delivery: 'current' | 'earlier' | null }) | null;
  remaining: ItemDescription[];
};

function showsPlan(message: BaseMessage, plan: RunSupervisorState) {
  if (!ToolMessage.isInstance(message) || message.status === 'error'
    || !['submit_work', 'adjust_plan', 'review_current'].includes(message.name ?? '')) return false;
  try {
    return isDeepStrictEqual(JSON.parse(message.text)?.plan, plan);
  } catch {
    return false;
  }
}

export function hasPlanConfirmation(messages: readonly BaseMessage[], plan: RunSupervisorState) {
  return messages.some(message => showsPlan(message, plan));
}

/** Read the work adopted for this invocation and the native receipts visible to the model. */
export function buildWorkProgress({ plan, messages, runId, taskId }: {
  plan: RunSupervisorState | null;
  messages: readonly BaseMessage[];
  runId: string;
  taskId: string;
}): WorkProgress | null {
  if (!plan || plan.runId !== runId) return null;
  const items = plan.plan.filter(item => item.status !== 'superseded');
  if (!items.length) return null;

  const visible = toolProtocolSafeMessages(messages);
  const pairs = readCapabilityExecutionPairs(visible);
  const arrival = pairs.filter(({ metadata }) => metadata.runId === runId && metadata.taskId === taskId).at(-1);
  const executions = pairs.flatMap(pair => pair.record.kind === 'executed' && !pair.record.execution.independent
    ? [{ pair, result: pair.record.result, workItemId: pair.record.execution.workItemId }] : []);
  const pending = items.filter(item => item.status === 'pending');
  const pendingProgress = pending.map(({ capability, objective, id }) => {
    const latest = executions.filter(execution => execution.workItemId === id).at(-1);
    const delivery = latest?.result.status === 'returned' && latest.result.delivery
      ? latest.pair === arrival ? 'current' as const : 'earlier' as const
      : null;
    return { capability, objective, executed: !!latest, delivery };
  });
  const [first, ...rest] = pendingProgress;
  const accepted = items.length - pending.length;
  // A new run can adopt work without seeing its original private submission.
  // Keep the remaining order available for a revision in that case.
  const remaining = rest.length && !hasPlanConfirmation(visible, plan)
    ? rest.map(({ capability, objective }) => ({ capability, objective })) : [];
  return {
    total: items.length,
    accepted,
    executed: accepted + pendingProgress.filter(item => item.executed).length,
    awaitingAcceptance: pendingProgress.filter(item => item.delivery).length,
    current: first ? { capability: first.capability, objective: first.objective, delivery: first.delivery } : null,
    remaining,
  };
}

export function renderCurrentWorkItem({ capability, objective }: ItemDescription): string {
  return `Current item (${capability}): ${objective}`;
}

export function renderWorkProgress(progress: WorkProgress): string {
  const { total, accepted, executed, awaitingAcceptance, current, remaining } = progress;
  const lines = [`Work progress at this handoff: ${accepted} of ${total} accepted, ${executed} executed, ${awaitingAcceptance} awaiting acceptance.`];
  if (current) lines.push(renderCurrentWorkItem(current));
  if (current?.delivery === 'current') lines.push('A delegation result just returned.');
  if (current?.delivery === 'earlier') lines.push('An earlier delegation result is available.');
  if (remaining.length) lines.push('Other pending items, in order:',
    ...remaining.map(({ capability, objective }) => `- ${capability}: ${objective}`));
  return lines.join('\n');
}
