import { HumanMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../messages';
import type { CapabilityExecutionResult } from './capabilityExecution';
import type { BaseMessage } from '@langchain/core/messages';
import { Annotation, messagesStateReducer } from '@langchain/langgraph';
import { randomUUID } from 'node:crypto';
import type {
  CapabilityMessageLane,
  UserRequest,
} from './types';
import {
  mergeToolAuthorizations,
  type ToolAuthorizationRecord,
} from '../../autoReview/reviewAuthorizations';
import type { DelegationTarget } from './runSupervisor/delegateCapabilityTool';
import type { RunSupervisorState } from './runSupervisor/state';
import type { CapabilityDisclosureState } from './runSupervisor/capabilityDisclosure';

export type SessionToolAuthorizationState = {
  generation: string;
  records: ToolAuthorizationRecord[];
};

export type OrchestratorTerminalErrorState = {
  readonly id: string;
  readonly node: string;
  readonly name: string;
  readonly message: string;
  readonly code: string | null;
  readonly langChainErrorCode: string | null;
};

type DirectDelegation = { phase: 'pending'; callId: string; capability: string; objective: string; briefing: string }
  | ({ phase: 'settled' } & Pick<CapabilityExecutionResult, 'status' | 'reviewDecision' | 'deliverables' | 'initialInputTokens'>);

const orchestratorStateChannels = {
  // One selected item for the pending tool call; cleared when the call settles.
  runDelegationTarget: Annotation<DelegationTarget | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runDirectDelegation: Annotation<DirectDelegation | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runSupervisorState: Annotation<RunSupervisorState>({
    reducer: (_prev, next) => next,
    default: () => ({ runId: null, goal: null, plan: [] }),
  }),
  runCapabilityDisclosure: Annotation<CapabilityDisclosureState | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  messages: Annotation<BaseMessage[]>({
    reducer: messagesStateReducer,
    default: () => [],
  }),
  runUserRequest: Annotation<UserRequest | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runIterationCount: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  runTerminalError: Annotation<OrchestratorTerminalErrorState | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runId: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  taskId: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  sessionToolAuthorizations: Annotation<SessionToolAuthorizationState>({
    // Replace the complete generation-scoped snapshot atomically so grants
    // cannot outlive or become detached from the registry generation that owns them.
    reducer: (_prev, next) => ({
      generation: next.generation,
      records: mergeToolAuthorizations([], next.records),
    }),
    default: () => ({ generation: '', records: [] }),
  }),
};

export const ORCHESTRATOR_STATE_CHANNEL_NAMES = Object.keys(orchestratorStateChannels);

export const OrchestratorState = Annotation.Root(orchestratorStateChannels);

export type OrchestratorStateType = typeof OrchestratorState.State;

export type OrchestratorRunState = Pick<
  OrchestratorStateType,
  | 'runDelegationTarget'
  | 'runCapabilityDisclosure'
  | 'runDirectDelegation'
  | 'runUserRequest'
  | 'runIterationCount'
  | 'runTerminalError'
  | 'runId'
  | 'taskId'
>;

export type BuildOrchestratorRunOptions = {
  /** Stable user-task identity. A fresh task receives a new value by default. */
  taskId?: string;
};

export function buildRunStateReset(
  options: BuildOrchestratorRunOptions = {},
): OrchestratorRunState {
  return {
    runDelegationTarget: null,
    runCapabilityDisclosure: null,
    runDirectDelegation: null,
    runUserRequest: null,
    runIterationCount: 0,
    runTerminalError: null,
    runId: randomUUID().slice(0, 8),
    taskId: options.taskId ?? randomUUID(),
  };
}

export function buildOrchestratorRunInput(
  messages: BaseMessage[],
  options: BuildOrchestratorRunOptions = {},
) {
  const reset = buildRunStateReset(options);
  messages = messages.map((message) => message._getType() === 'human'
    ? setAgentMessageMetadata(new HumanMessage({ ...message, content: message.content }), { runId: reset.runId })
    : message);
  return {
    messages,
    ...reset,
  };
}

export type { CapabilityMessageLane };
