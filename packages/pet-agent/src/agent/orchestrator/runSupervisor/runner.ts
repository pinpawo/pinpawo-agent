import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { CapabilityCatalog } from './capabilityCatalog';
import type { CapabilityDisclosureState } from './capabilityDisclosure';
import type { RunSupervisorState } from './state';
import type { AgentInvocationHint } from '../../../types/invocationHint';

export type RunSupervisorMode = 'entry' | 'boundary';
export type SupervisorWork = 'plan' | 'once';

export type RunSupervisorInput = {
  readonly mode: RunSupervisorMode;
  /** Work guidance at Entry, or the source of the settled delegation at a boundary. */
  readonly work: SupervisorWork;
  /** Intent passed by Entry, distinct from the source of a return receipt. */
  readonly entryWork?: SupervisorWork;
  /** A final reply may still consume the last receipt when Root's execution budget is exhausted. */
  readonly delegationBudgetReached?: true;
  readonly inputId: string;
  readonly runId: string;
  readonly userRequest: string;
  readonly hint?: AgentInvocationHint;
  readonly state: RunSupervisorState;
  /** Canonical records. The adapter selects the history for this invocation's phase. */
  readonly messages: readonly BaseMessage[];
  readonly catalog: CapabilityCatalog;
  readonly capabilityDisclosure: CapabilityDisclosureState;
};

export type RunSupervisorResult = {
  /** New work records and the final reply. Delegation uses Command.PARENT. */
  readonly messages: readonly BaseMessage[];
  readonly capabilityDisclosure: CapabilityDisclosureState;
} & (
  | { readonly work: 'plan'; readonly runSupervisorState: RunSupervisorState }
  | { readonly work: 'once' }
);

export interface RunSupervisorRunner {
  invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult>;
}
