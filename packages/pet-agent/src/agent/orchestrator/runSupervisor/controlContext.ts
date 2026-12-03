import { createHash } from 'node:crypto';
import type { BaseMessage } from '@langchain/core/messages';
import type { SelectedWork } from './protocol';
import { planQueueView, type RunSupervisorState } from './state';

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

export function planDecisionFeedback(state: RunSupervisorState, error: string): string {
  const plan = planQueueView(state);
  const currentTask = plan.items.find(({ status }) => status === 'pending') ?? null;
  return JSON.stringify({ error, currentTask, plan });
}

/** Root rechecks availability using the already validated execution origin. */
export class CapabilityUnavailableError extends SupervisorDecisionError {
  constructor(readonly origin: SelectedWork['origin']) {
    super('Capability is no longer available.');
  }
}

export function identity(kind: string, ...parts: string[]) {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;
}
