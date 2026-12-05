import { createHash } from 'node:crypto';
import type { BaseMessage } from '@langchain/core/messages';
import { currentSupervisorTask, type RunSupervisorState } from './state';

export type SupervisorControlContext = {
  state: RunSupervisorState;
  runId: string;
  taskId: string;
  userRequest: string;
  mode: 'entry' | 'boundary';
  allowedCapabilityNames: readonly string[];
  /** Root-owned records, never the model's proposed transcript. */
  messages: readonly BaseMessage[];
};

/** A valid tool call whose requested transition is not available in the current plan. */
export class SupervisorDecisionError extends Error {}

export function planDecisionFeedback(plan: RunSupervisorState, error: string): string {
  return JSON.stringify({ error, currentTask: currentSupervisorTask(plan), plan });
}

export function identity(kind: string, ...parts: string[]) {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;
}

export function workItemId(runId: string, submissionCallId: string, index = 0): string {
  return identity('task', runId, submissionCallId, String(index));
}
