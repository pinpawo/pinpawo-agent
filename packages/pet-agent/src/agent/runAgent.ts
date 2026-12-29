import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentRuntimeContext, type AgentRuntimeContext } from '../runtime/context';
import { EVIDENCE_LANE, SUPERVISOR_LANE, getAgentMessageLane, withoutDeliveryReferences } from './messages/metadata';
import { readMessageText } from '../utils/messages';
import type { AgentCapability } from '../types/capability';
import {
  filterAvailableToolkits,
  type AgentToolkit,
  type ToolkitReviewCapabilities,
} from '../types/toolkit';
import { compileAgentRegistry } from './orchestrator/registry';
import type { CompiledAgentRegistry } from './orchestrator/registry';
import type { GlobalReviewPolicy } from './orchestrator/review/globalReviewPolicy';
import {
  buildOrchestratorRunInput,
  ORCHESTRATOR_RECURSION_LIMIT,
  type OrchestratorGraph,
} from './createAgentRuntime';

export type AgentInvokeInput = {
  /** Host-owned context reapplied on each invocation, including resumes. */
  context?: AgentRuntimeContext;
  messages: BaseMessage[];
  threadId: string;
  capabilities?: AgentCapability[];
  toolkits?: AgentToolkit[];
  signal?: AbortSignal;
  globalReviewPolicy?: GlobalReviewPolicy;
  /** Optional allowlist exposed through the Supervisor document workspace. */
  allowedCapabilityNames?: string[];
  /** Host may interrupt this invocation at the committed delegation boundary. */
  onDelegationComplete?: () => void | Promise<void>;
};

export type AgentRunResult = {
  reply: string;
  messages: BaseMessage[];
};

function readReply(messages: BaseMessage[]): string {
  const last = messages.at(-1);
  if (!last) return '';
  if (typeof last.content === 'string') return readMessageText(last);
  // Expand blocks only for an AI reply without pending tool calls.
  return AIMessage.isInstance(last) && !last.tool_calls?.length
    ? readMessageText(last)
    : '';
}

/**
 * Public SDK convenience entry: invoke a graph once and project its final reply.
 * Production Host turns use the graph's streaming API instead of this wrapper.
 * AgentInvokeInput and buildAgentRunnableConfig are shared with that Host path;
 * removing this entry would not remove those helpers or model/protocol handling.
 */
export async function runAgent(
  graph: OrchestratorGraph,
  input: AgentInvokeInput,
  options: {
    /** Host-precompiled registry. Reused as-is when the host owns run preparation. */
    registry?: CompiledAgentRegistry;
    /** Host runtime capabilities; independent from whether a human UI exists. */
    reviewCapabilities?: ToolkitReviewCapabilities;
  } = {},
): Promise<AgentRunResult> {
  const registry = options.registry ?? compileAgentRegistry({
    toolkits: await filterAvailableToolkits(input.toolkits ?? []),
    capabilities: input.capabilities ?? [],
  });

  const result = await graph.invoke(
    buildOrchestratorRunInput(input.messages),
    buildAgentRunnableConfig(input, { ...options, registry }),
  );

  // Supervisor working messages can repeat private evidence in query arguments.
  // Keep those calls and receipts together in Root, outside the SDK result.
  const messages = ((result as { messages?: BaseMessage[] }).messages ?? [])
    .filter(message => {
      const lane = getAgentMessageLane(message);
      return lane !== EVIDENCE_LANE && lane !== SUPERVISOR_LANE;
    })
    .map(withoutDeliveryReferences);

  return {
    reply: readReply(messages),
    messages,
  };
}

/** Project invocation data once; Hosts may add framework callbacks and interface metadata. */
export function buildAgentRunnableConfig(
  input: AgentInvokeInput,
  options: {
    registry: CompiledAgentRegistry;
    reviewCapabilities?: ToolkitReviewCapabilities;
  },
) {
  if (!input.threadId?.trim()) {
    throw new Error('Orchestrator requires a non-empty threadId.');
  }
  return {
    context: getAgentRuntimeContext(input),
    signal: input.signal,
    configurable: {
      registry: options.registry,
      thread_id: input.threadId,
      ...(input.globalReviewPolicy ? { globalReviewPolicy: input.globalReviewPolicy } : {}),
      ...(options.reviewCapabilities ? { reviewCapabilities: options.reviewCapabilities } : {}),
      ...(input.allowedCapabilityNames !== undefined
        ? { allowedCapabilityNames: input.allowedCapabilityNames }
        : {}),
      ...(input.onDelegationComplete !== undefined
        ? { onDelegationComplete: input.onDelegationComplete }
        : {}),
    },
    // The soft iteration guard is the normal stop; this is the final loop breaker.
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT,
  };
}
