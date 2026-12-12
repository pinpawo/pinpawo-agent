import type {
  Deliverable,
  ReceivedOperationBlock,
  ToolAuthorizationMode,
  ToolAuthorizationSafetyLevel,
  TokenUsageSnapshot,
} from '@pinpawo/agent-contracts';
import type {
  AgentOperationPhase,
  AgentOperationRaw,
} from './events';
import type { AgentNotice } from './notice';
import type { PendingInterruptProjection, ReviewDispatchReceipt } from './review';

export const AGENT_SESSION_SNAPSHOT_VERSION = 5 as const;

/** Execution evidence attached to a reply; never additional assistant prose. */
export type AgentResultReference = {
  id: string;
  title: string;
  text: string;
};

export type AgentToolCallStatus = 'running' | 'completed' | 'failed' | 'interrupted';

/** A tool the main agent called in this message, as the model wrote the call. */
export type AgentMessageToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: AgentToolCallStatus;
  /** A failed call's result, as the tool returned it. */
  error?: string;
};

export type AgentMessageEntry = {
  id: string;
  type: 'message';
  role: 'user' | 'assistant' | 'system' | 'subagent';
  text: string;
  /** Assistant only. A message that calls tools may have no text. */
  toolCalls?: AgentMessageToolCall[];
  resultReferences?: AgentResultReference[];
  deliverables?: Deliverable[];
  /**
   * System only: the notice this message shows. `text` is its default text;
   * clients render the notice in their own language when they know its code.
   */
  notice?: AgentNotice;
  status: 'streaming' | 'completed';
  requestId?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type AgentOperationEntry = {
  id: string;
  type: 'operation';
  requestId: string;
  operationKey: string;
  kind: string;
  title: string;
  phase: AgentOperationPhase;
  target?: string;
  summary?: string;
  blocks?: ReceivedOperationBlock[];
  operationSource?: {
    provider: 'toolkit' | 'runtime';
    name: string;
    toolName?: string;
    callId?: string;
  };
  startedAt?: number;
  updatedAt?: number;
  completedAt?: number;
  /** Transient tool payload retained by the canonical projection when supplied. */
  raw?: AgentOperationRaw;
};

export type AgentTimelineEntry =
  | AgentMessageEntry
  | AgentOperationEntry;

/** Largest `timelineLimit` a snapshot or resume may ask for. */
export const AGENT_TIMELINE_LIMIT_MAX = 500;

export type AgentTimelineWindow = {
  omitted: number;
};

export type AgentSessionMessageInput = {
  resultReferences?: AgentResultReference[];
  deliverables?: Deliverable[];
  notice?: AgentNotice;
  id?: string;
  role: AgentMessageEntry['role'];
  text: string;
  requestId?: string;
  createdAt?: string;
};

export type AgentRunActivity =
  | 'thinking'
  | 'using_tool'
  | 'streaming';

/** A compact, display-ready projection of the active delegation plan. */
export type AgentPlan = {
  items: AgentPlanItem[];
};

export type AgentPlanItem = {
  id: string;
  capability: string;
  task: string;
  status: 'completed' | 'active' | 'pending';
};

type AgentRunTiming = {
  startedAt?: number;
  updatedAt?: number;
};

export type AgentRunView =
  | AgentRunTiming & {
      requestId: string;
      state: 'running';
      activity: AgentRunActivity;
    }
  | AgentRunTiming & {
      requestId: string;
      state: 'interrupting';
    };

export type AgentActorView = {
  label: string;
  summary: string;
};

/** `file` currently means native PDF input, not arbitrary binary formats. */
export type AgentInputModality = 'text' | 'image' | 'file';

export type AgentModelProfileSummary = {
  id: string;
  label: string;
  provider?: string;
  model?: string;
  endpointHost?: string;
  contextWindowTokens?: number;
  inputModalities: AgentInputModality[];
  available: boolean;
  compatible: boolean;
  issues: string[];
};

export type AgentRuntimeView = {
  /** Version of the Host build serving this session. */
  hostVersion?: string;
  modelProfileId?: string;
  modelProfileLabel?: string;
  modelProfileAvailable?: boolean;
  modelProfileCompatible?: boolean;
  modelProfileIssues?: string[];
  model?: string;
  inputModalities?: AgentInputModality[];
  requiredInputModalities?: AgentInputModality[];
  toolAuthorizationMode?: ToolAuthorizationMode;
  autoAuthorizationSafetyLevel?: ToolAuthorizationSafetyLevel;
  cwd?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspaceRoot?: string;
  stateRoot?: string;
  contextWindow?: number;
  contextCompactionWatermarkTokens?: number;
};

export type AgentSession = {
  sessionId: string;
  kind: 'chat';
  actor?: AgentActorView;
  timeline: AgentTimelineEntry[];
  /**
   * Present when `timeline` is the newest part of the session only. `omitted`
   * entries come before it; ask again with a larger `timelineLimit`, or none,
   * to read them.
   */
  timelineWindow?: AgentTimelineWindow;
  activeRun: AgentRunView | null;
  pendingInterrupt: PendingInterruptProjection | null;
  /** Latest Host settlement; only pendingInterrupt offers an actionable review. */
  reviewDispatchReceipt?: ReviewDispatchReceipt;
  /** Ephemeral delegation plan, separate from the durable conversation timeline. */
  currentPlan?: AgentPlan | null;
  runtime?: AgentRuntimeView;
  /** Latest completed run usage, when the provider reports it. */
  tokenUsage?: TokenUsageSnapshot;
  /** Process-observed cumulative usage for this session. */
  sessionTokenUsage?: TokenUsageSnapshot & { scope: 'session' };
};

export type AgentSessionSummary = {
  id: string;
  kind: AgentSession['kind'];
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  active: boolean;
};
