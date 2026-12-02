import { createHash } from 'node:crypto';
import type { BaseMessage } from '@langchain/core/messages';
import type { RunSupervisorMode } from './runner';
import type { RunSupervisorState } from './state';

export type SupervisorControlContext = {
  state: RunSupervisorState;
  runId: string;
  taskId: string;
  userRequest: string;
  mode: RunSupervisorMode;
  allowedCapabilityNames: readonly string[];
  /** Root-owned records, never the model's proposed transcript. */
  messages: readonly BaseMessage[];
};

/** A valid tool call whose requested transition is not available in the current plan. */
export class SupervisorDecisionError extends Error {}

export function identity(kind: string, ...parts: string[]) {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;
}
