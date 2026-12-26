import type { ProviderTokenUsage } from '../agent/tokenUsage';
import type { DelegationMessageScope } from '../agent/messages/metadata';
import type { BaseMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AnyStateSchema, LangGraphRunnableConfig } from '@langchain/langgraph';
import type { StructuredTool } from '@langchain/core/tools';
import type { AnyAgentMiddleware } from 'langchain';
import type { SystemPromptSection } from './systemPrompt';
import type { AgentRuntimeContext } from '../runtime/context';
import type { ModelInputModality, ToolOperationMetadata } from './toolkit';
import type { DelegationScope } from './scope';

export type SubagentExecutionScope = DelegationScope & {
  workdir?: string | null;
};

export type SubagentRuntimeContext = AgentRuntimeContext & {
  executionScope?: SubagentExecutionScope;
  /** Input formats declared by the selected model profile. */
  readonly modelInputModalities?: readonly ModelInputModality[];
  [key: string]: unknown;
};

export type SubagentToolOperationMetadata = ToolOperationMetadata & {
  source?: {
    provider: 'toolkit' | 'runtime';
    name: string;
    toolName?: string;
  };
};

type SubagentToolEventMetadata = {
  operation?: SubagentToolOperationMetadata;
};

export type SubagentToolLifecycleEvent =
  | ({
      event: 'on_tool_start';
      toolCallId?: string;
      name: string;
      input: unknown;
    } & SubagentToolEventMetadata)
  | ({
      event: 'on_tool_event';
      toolCallId?: string;
      name: string;
      data: unknown;
    } & SubagentToolEventMetadata)
  | ({
      event: 'on_tool_end';
      toolCallId?: string;
      name: string;
      output: unknown;
    } & SubagentToolEventMetadata)
  | ({
      event: 'on_tool_error';
      toolCallId?: string;
      name: string;
      error: unknown;
    } & SubagentToolEventMetadata);

export type SubagentRuntimeEvent = {
  event: 'on_runtime_event';
  name: string;
  data: unknown;
};

export type SubagentPromptSection = SystemPromptSection;

export type SubagentInputState = {
  promptSections: readonly SubagentPromptSection[];
  operations?: Record<string, SubagentToolOperationMetadata>;
  messages: BaseMessage[];
  /** Logical model rounds for this invocation, retained across review resumes. */
  maxIterations?: number;
  contextWindowTokens?: number;
  generationReserveTokens?: number;
};

export type SubagentRunInput = SubagentInputState & {
  model: BaseChatModel;
  tools: StructuredTool[];
  /** A delegation in a native scope that retains the Subagent state. */
  continuation?: {
    scope: DelegationMessageScope;
    /** Applies to new Worker writes only, including after an approval resume. */
    evidenceOwner?: string;
    /** Rendered Root history. Native records remain in checkpoint state. */
    modelHistory: readonly BaseMessage[];
    briefing: HumanMessage;
    readDeliverableUris: (state: Readonly<Record<string, unknown>>) => string[];
  };
  /** Native state fields assembled from the selected Toolkits. */
  stateSchema?: AnyStateSchema;
  middleware?: AnyAgentMiddleware[];
  /** Read-only invocation data exposed to tools as ToolRuntime.context. */
  runtimeContext?: SubagentRuntimeContext;
  runnableConfig?: LangGraphRunnableConfig;
  signal?: AbortSignal;
};

export type SubagentResult = {
  /** The native agent.invoke result, including Toolkit execution state. */
  state: Readonly<Record<string, unknown>>;
  /** Terminal review outcome for this invocation; no retained execution or resume state. */
  reviewDecision?: 'reject' | 'cancel';
  /** Existing deliverables before this invocation started. */
  continuation?: { priorDeliverableUris: readonly string[] };
  /** Usage reported by this invocation, independent of transcript storage. */
  tokenUsage?: ProviderTokenUsage | null;
  /** Measured first model request, before this invocation adds its own tool history. */
  initialInputTokens?: number;
  messages: BaseMessage[];
  /** This invocation's textual output for the parent tool result, not a history-message reference. */
  output: string | null;
};
