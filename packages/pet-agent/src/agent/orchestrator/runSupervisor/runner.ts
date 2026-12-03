import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { CapabilityCatalog } from './capabilityCatalog';
import type { CapabilityDisclosureState } from './capabilityDisclosure';
import type { RunSupervisorState } from './state';
import type { AgentInvocationHint } from '../../../types/invocationHint';

export type RunSupervisorMode = 'entry' | 'boundary';

export type RunSupervisorInput = {
  readonly mode: RunSupervisorMode;
  /** Once is a Supervisor invocation, not a different Root queue or executor. */
  readonly work?: 'once';
  /** The current independent execution has settled. Only reply tools are available. */
  readonly onceSettled?: boolean;
  readonly inputId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly userRequest: string;
  readonly hint?: AgentInvocationHint;
  readonly state: RunSupervisorState;
  /** Canonical records; the adapter selects main + this run's work lane. */
  readonly messages: readonly BaseMessage[];
  readonly catalog: CapabilityCatalog;
  readonly capabilityDisclosure: CapabilityDisclosureState;
};

export type RunSupervisorResult = {
  readonly work?: 'once';
  readonly runSupervisorState: RunSupervisorState;
  /** New work records and, when executing, the Supervisor's request handed to Root. */
  readonly messages: readonly BaseMessage[];
  readonly capabilityDisclosure: CapabilityDisclosureState;
};

export interface RunSupervisorRunner {
  invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult>;
}
