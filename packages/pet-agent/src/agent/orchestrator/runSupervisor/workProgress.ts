import { isDeepStrictEqual } from 'node:util';
import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { toolProtocolSafeMessages } from '../../messages';
import { isSupervisorControlTool } from './protocol';
import type { RunSupervisorState } from './state';

type ItemDescription = { capability: string; objective: string };

type WorkProgress = {
  total: number;
  completed: number;
  current: ItemDescription | null;
  remaining: ItemDescription[];
};

/** Project both live and replayed receipts at the model boundary. The original
 * state, tool calls and receipts remain available for handoffs and diagnostics. */
export function supervisorPlanReceipt(message: BaseMessage): BaseMessage {
  if (!ToolMessage.isInstance(message) || !isSupervisorControlTool(message.name ?? '')) return message;
  // A successful delegation carries Worker output, never a control snapshot.
  if (message.name === 'delegate_capability' && message.status !== 'error') return message;
  let payload;
  try {
    payload = JSON.parse(message.text);
  } catch {
    return message;
  }
  if (!Array.isArray(payload?.plan?.plan)) return message;
  const { runId, plan } = payload.plan;
  return new ToolMessage({ ...message,
    // A rejected delegation still needs its typed execution record.
    artifact: message.name === 'delegate_capability' ? message.artifact : undefined,
    content: JSON.stringify({ ...payload, plan: { runId, plan } }),
  });
}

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

/** The plan owns checklist status. Compaction only changes which details need repeating. */
export function buildWorkProgress({ plan, messages, runId }: {
  plan: RunSupervisorState | null;
  messages: readonly BaseMessage[];
  runId: string;
}): WorkProgress | null {
  if (!plan || plan.runId !== runId) return null;
  const items = plan.plan.filter(item => item.status !== 'superseded');
  if (!items.length) return null;

  const pending = items.filter(item => item.status === 'pending');
  const [current, ...rest] = pending.map(({ capability, objective }) => ({ capability, objective }));
  return {
    total: items.length,
    completed: items.length - pending.length,
    current: current ?? null,
    remaining: rest.length && hasPlanConfirmation(toolProtocolSafeMessages(messages), plan) ? [] : rest,
  };
}

export function renderCurrentWorkItem({ capability, objective }: ItemDescription): string {
  return `Current item (${capability}): ${objective}`;
}

export function renderWorkProgress(progress: WorkProgress): string {
  const { total, completed, current, remaining } = progress;
  const lines = [`Plan progress: ${completed} of ${total} items marked complete.`];
  if (current) lines.push(renderCurrentWorkItem(current));
  if (remaining.length) lines.push('Other pending items, in order:',
    ...remaining.map(({ capability, objective }) => `- ${capability}: ${objective}`));
  return lines.join('\n');
}
