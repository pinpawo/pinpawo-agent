import { HumanMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../messages';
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
import type { RunSupervisorState } from './runSupervisor/state';
import type { CapabilityDisclosureState } from './runSupervisor/capabilityDisclosure';
import type { PendingDelegation } from './runSupervisor/protocol';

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

const orchestratorStateChannels = {
  runSupervisorState: Annotation<RunSupervisorState>({
    reducer: (_prev, next) => next,
    default: () => ({ runId: null, goal: null, plan: [] }),
  }),
  runCapabilityDisclosure: Annotation<CapabilityDisclosureState | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runPendingDelegation: Annotation<PendingDelegation | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  runReviewAnswers: Annotation<string[]>({
    // An empty update starts a new run. Replaying a prefix keeps its order.
    reducer: (previous, next) => next.length ? [...new Set([...previous, ...next])] : [],
    default: () => [],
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
  sessionToolAuthorizations: Annotation<SessionToolAuthorizationState, SessionToolAuthorizationState & { merge?: boolean }>({
    // Siblings share a pre-dispatch snapshot. Combine their grants only within
    // that generation. Explicit replacements must still be able to clear grants.
    reducer: (prev, next) => ({
      generation: next.generation,
      records: mergeToolAuthorizations(next.merge && prev.generation === next.generation ? prev.records : [], next.records),
    }),
    default: () => ({ generation: '', records: [] }),
  }),
};

export const ORCHESTRATOR_STATE_CHANNEL_NAMES = Object.keys(orchestratorStateChannels);

export const OrchestratorState = Annotation.Root(orchestratorStateChannels);

export type OrchestratorStateType = typeof OrchestratorState.State;

export type OrchestratorRunState = Pick<
  OrchestratorStateType,
  | 'runCapabilityDisclosure'
  | 'runPendingDelegation'
  | 'runReviewAnswers'
  | 'runUserRequest'
  | 'runIterationCount'
  | 'runTerminalError'
  | 'runId'
>;

export function buildRunStateReset(): OrchestratorRunState {
  return {
    runCapabilityDisclosure: null,
    runPendingDelegation: null,
    runReviewAnswers: [],
    runUserRequest: null,
    runIterationCount: 0,
    runTerminalError: null,
    // This alone owns run identity, including when providers reuse tool call IDs.
    runId: randomUUID(),
  };
}

export function buildOrchestratorRunInput(
  messages: BaseMessage[],
) {
  const reset = buildRunStateReset();
  messages = messages.map((message) => message._getType() === 'human'
    ? setAgentMessageMetadata(new HumanMessage({ ...message, content: message.content }), { runId: reset.runId })
    : message);
  return {
    messages,
    ...reset,
  };
}

export type { CapabilityMessageLane };
