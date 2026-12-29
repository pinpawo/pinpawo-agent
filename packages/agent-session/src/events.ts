import type {
  Deliverable,
  ReceivedOperationBlock,
  TokenUsageSnapshot,
} from '@pinpawo/agent-contracts';
import type { AgentMessageToolCall, AgentPlan, AgentResultReference, AgentToolCallStatus } from './domain';
import type { AgentErrorCode, AgentNoticeFields, AgentSystemNoticeCode } from './notice';
import type { PendingInterruptProjection } from './review';

export type AgentRuntimeEvent =
  | { type: 'usage.updated'; requestId: string; usage: TokenUsageSnapshot & { scope: 'session' } }
  | AgentRunStartedEvent
  | AgentRunInterruptedEvent
  | AgentAssistantMessageEvent
  | AgentToolCallMessageEvent
  | AgentToolCallSettledEvent
  | AgentSubagentMessageCompletedEvent
  | AgentOperationEvent
  | AgentPlanUpdatedEvent
  | AgentInterruptRequestedEvent
  | AgentSystemNoticeEvent
  | AgentErrorEvent;

/**
 * Opens a run for every observer of the session, including observers that did
 * not originate the input. `initiator` describes the transport-side source;
 * it deliberately does not name any composing Host such as Studio.
 */
export type AgentRunStartedEvent = {
  type: 'run.started';
  requestId: string;
  initiator: 'client' | 'host';
  input?: {
    role: 'user';
    text: string;
  };
};

/** Terminates a run that did not reach a message/review/error boundary. */
export type AgentRunInterruptedEvent = {
  type: 'run.interrupted';
  requestId: string;
  message?: string;
};

export type AgentAssistantMessageEvent =
  | AgentMessageDeltaEvent
  | AgentMessageCompletedEvent;

export type AgentMessageDeltaEvent = {
  type: 'message.delta';
  requestId: string;
  /**
   * The upstream model lifecycle id this delta belongs to. Carrying it makes
   * assistant identity explicit, so the projection keys messages the same way
   * operations and subagent messages are keyed instead of inferring ownership
   * from timeline position and streaming status.
   */
  messageId: string;
  role: 'assistant';
  text: string;
};

export type AgentSubagentMessageCompletedEvent = {
  type: 'subagent.message.completed';
  requestId: string;
  /** The upstream child-model lifecycle id for this completed message block. */
  messageId: string;
  /** Namespace disambiguates model lifecycle ids reused by child scopes. */
  namespace: string[];
  text: string;
};

export type AgentMessageCompletedEvent = {
  resultReferences?: AgentResultReference[];
  deliverables?: Deliverable[];
  type: 'message.completed';
  requestId: string;
  /** Identifies the streamed message this completion finalizes. */
  messageId: string;
  role: 'assistant';
  text: string;
  usage?: TokenUsageSnapshot;
};

/**
 * A committed message carries tool calls without ending the run. A parallel
 * branch can publish its call and settlement together when it returns.
 */
export type AgentToolCallMessageEvent = {
  type: 'message.tool_calls';
  requestId: string;
  /** The committed message's id; settlements refer to it. */
  messageId: string;
  text: string;
  toolCalls: Array<Omit<AgentMessageToolCall, 'status'>>;
};

/** One of a message's tool calls reached its outcome. */
export type AgentToolCallSettledEvent = {
  type: 'tool_call.settled';
  requestId: string;
  messageId: string;
  callId: string;
  status: Exclude<AgentToolCallStatus, 'running'>;
  /** A failed call's result, as the tool returned it. */
  error?: string;
};

export type AgentOperationPhase =
  | 'started'
  | 'updated'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type AgentOperationRaw = {
  input?: unknown;
  output?: unknown;
  error?: unknown;
};

export type AgentOperationEvent = {
  type: 'operation';
  requestId: string;
  phase: AgentOperationPhase;
  operation: {
    id?: string;
    kind: string;
    title?: string;
    target?: string;
    summary?: string;
    blocks?: ReceivedOperationBlock[];
    source?: {
      provider: 'toolkit' | 'runtime';
      name: string;
      toolName?: string;
      callId?: string;
    };
  };
  /**
   * Raw tool-call input/output/error. Transports currently preserve this
   * transient payload; consumers should prefer operation.summary/blocks for
   * stable display behavior.
   */
  raw?: AgentOperationRaw;
};

/** Replaces the current delegation plan; `null` clears it. */
export type AgentPlanUpdatedEvent = {
  type: 'plan.updated';
  requestId: string;
  plan: AgentPlan | null;
};

export type AgentInterruptRequestedEvent = {
  type: 'interrupt.requested';
  requestId: string;
  pendingInterrupt: PendingInterruptProjection;
  /** Tokens the run spent before it stopped on this interrupt. */
  usage?: TokenUsageSnapshot;
};

export type AgentSystemNoticeEvent = {
  type: 'system.notice';
  requestId: string;
  message: string;
} & AgentNoticeFields<AgentSystemNoticeCode>;

/** Bounded error classification only; excludes messages, stacks and request data. */
export type AgentErrorDiagnostics = {
  chain: { name: string; code?: string; status?: number }[];
};

export type AgentErrorEvent = {
  type: 'error';
  requestId: string;
  message: string;
  diagnostics?: AgentErrorDiagnostics;
} & AgentNoticeFields<AgentErrorCode>;
