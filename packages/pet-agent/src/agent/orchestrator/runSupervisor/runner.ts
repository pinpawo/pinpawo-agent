import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { CapabilityCatalog } from './capabilityCatalog';
import type { CapabilityDisclosureState } from './capabilityDisclosure';
import type { WorkQueueSnapshot } from '../../workQueue/queue';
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
  readonly workQueue: WorkQueueSnapshot;
  /** Canonical records. The adapter selects the history for this invocation's phase. */
  readonly messages: readonly BaseMessage[];
  readonly catalog: CapabilityCatalog;
  readonly capabilityDisclosure: CapabilityDisclosureState;
};

export type RunSupervisorResult = {
  /** New work records and the final reply. Delegation uses Command.PARENT. */
  readonly messages: readonly BaseMessage[];
  readonly capabilityDisclosure: CapabilityDisclosureState;
  readonly workQueue: WorkQueueSnapshot;
};

export interface RunSupervisorRunner {
  invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult>;
}
