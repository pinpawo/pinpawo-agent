import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { CapabilityCatalog } from './capabilityCatalog';
import type { CapabilityDisclosureState } from './capabilityDisclosure';
import type { RunSupervisorState } from './state';
import type { AgentInvocationHint } from '../../../types/invocationHint';

export type RunSupervisorMode = 'entry' | 'boundary';

export type RunSupervisorInput = {
  readonly mode: RunSupervisorMode;
  /** Reconsider outstanding work at the first handoff for a new plan. */
  readonly replan?: true;
  /** A final reply may still consume the last receipt when Root's execution budget is exhausted. */
  readonly delegationBudgetReached?: true;
  readonly remainingDelegations?: number;
  readonly threadId?: string | null;
  readonly inputId: string;
  readonly runId: string;
  readonly hint?: AgentInvocationHint;
  readonly state: RunSupervisorState;
  /** Canonical records. The adapter selects the history for this invocation's phase. */
  readonly messages: readonly BaseMessage[];
  readonly catalog: CapabilityCatalog;
  readonly capabilityDisclosure: CapabilityDisclosureState;
};

export type RunSupervisorResult = {
  /** The child finished from a saved parallel request before Root recorded its handoff. */
  readonly parallel?: true;
  /** New work records and the final reply or recovered parallel request. */
  readonly messages: readonly BaseMessage[];
  readonly capabilityDisclosure: CapabilityDisclosureState;
  readonly runSupervisorState: RunSupervisorState;
};

export interface RunSupervisorRunner {
  invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult>;
}
