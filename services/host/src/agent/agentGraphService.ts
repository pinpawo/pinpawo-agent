import { createSessionUsageTracker, createTransientSessionUsageStore, summarizeSessionUsage, type SessionUsageStore } from './sessionUsageLedger';
import { readTuiCheckpointTokenUsage } from '../conversation/transcriptProjection';
import type { TokenUsageSnapshot } from '@pinpawo/pet-agent';
import {
  buildOrchestratorRunInput,
  buildReviewCommand,
  compactOrchestratorMessages,
  createOrchestratorGraph,
  buildAgentRunnableConfig,
  readPendingInterrupt,
  readLatestProviderInputTokens,
  mainConversationMessages,
  type OrchestratorStateType,
  type PendingInterrupt,
} from '@pinpawo/pet-agent';
import type { BaseMessage } from '@langchain/core/messages';
import { rootStreamModes, type RootGraphChunk } from '../events/rootStreamEventAdapter';
import type { AgentPlan } from '@pinpawo/agent-session';
import type { AgentChannelSetup } from './agentChannel';
import { HOST_INTERFACE_CONFIG_KEY } from '../chatInterface';
import { projectCurrentPlan } from '../conversation/currentPlanProjection';
import { createLangfuseCallbacks } from '../langfuseTracing';

const HEADLESS_REVIEW_CAPABILITIES = {
  humanReview: false,
  sessionAuthorization: true,
};

function resolveReviewCapabilities(setup: AgentChannelSetup) {
  return setup.interfaceContext?.kind
    ? setup.interfaceContext.capabilities
    : HEADLESS_REVIEW_CAPABILITIES;
}

function buildAgentGraphRunConfig(setup: AgentChannelSetup) {
  const config = buildAgentRunnableConfig(setup.input, {
    registry: setup.registry,
    reviewCapabilities: resolveReviewCapabilities(setup),
  });
  return {
    ...config,
    configurable: {
      ...config.configurable,
      ...(setup.interfaceContext?.kind
        ? { [HOST_INTERFACE_CONFIG_KEY]: setup.interfaceContext }
        : {}),
    },
  };
}

export function buildAgentGraphConfigurable(setup: AgentChannelSetup) {
  return buildAgentGraphRunConfig(setup).configurable;
}

/**
 * A person's reply to a pending interrupt, in the Host's own terms. The
 * interrupt's kind owns what `value` means; the Host neither reads nor
 * builds it. The Runtime builds the LangGraph command for the current form.
 */
export type InterruptResume = {
  interruptId: string;
  value: unknown;
};

export type HostGraphThreadState = {
  messages: BaseMessage[];
  sessionTokenUsage?: TokenUsageSnapshot & { scope: 'session' };
  /**
   * The interrupt this thread is waiting on, of any kind, decoded by the
   * Runtime. The Host forwards it without reading `payload.kind`.
   */
  pendingInterrupt: PendingInterrupt | null;
  currentPlan: AgentPlan | null;
};

export type HostGraphEventStream = AsyncIterable<RootGraphChunk>;

function readSnapshotMessages(snapshot: unknown): BaseMessage[] {
  const values = readSnapshotValues(snapshot);
  const messages = values?.messages;
  return Array.isArray(messages) ? messages as BaseMessage[] : [];
}

function readSnapshotValues(snapshot: unknown): Record<string, unknown> | null {
  const values = (snapshot as { values?: unknown } | null)?.values;
  return values && typeof values === 'object' && !Array.isArray(values)
    ? values as Record<string, unknown>
    : null;
}

/**
 * Reclaim checkpoint objects of the run's thread that pruned checkpoints left
 * behind. Only a store that supports it (FileSaver) does anything.
 */
export async function collectThreadGarbage(setup: AgentChannelSetup): Promise<void> {
  const store = setup.graphConfig.checkpoint as unknown as {
    collectThreadGarbage?: (threadId: string) => Promise<void>;
  } | undefined;
  if (typeof store?.collectThreadGarbage !== 'function') return;
  await store.collectThreadGarbage(setup.input.threadId);
}

export class HostGraphService {
  private readonly transientUsageStores = new WeakMap<object, SessionUsageStore>();

  private usageStore(setup: AgentChannelSetup): SessionUsageStore | undefined {
    const checkpoint = setup.graphConfig.checkpoint;
    if (!checkpoint) return undefined;
    const candidate = checkpoint as unknown as Partial<SessionUsageStore>;
    if (typeof candidate.readSessionUsage === 'function' && typeof candidate.putSessionUsageCall === 'function') {
      return candidate as SessionUsageStore;
    }
    let store = this.transientUsageStores.get(checkpoint);
    if (!store) {
      store = createTransientSessionUsageStore();
      this.transientUsageStores.set(checkpoint, store);
    }
    return store;
  }

  /** One native stream for the root graph and its Capability scopes. */
  async stream(
    setup: AgentChannelSetup,
    resume?: InterruptResume,
    onUsage?: (usage: TokenUsageSnapshot) => void,
    pending?: PendingInterrupt | null,
  ): Promise<HostGraphEventStream> {
    const graph = createOrchestratorGraph(setup.graphConfig);
    const input = resume
      ? buildReviewCommand(
        pending === undefined ? (await this.readThreadState(setup)).pendingInterrupt : pending, resume,
      )
      : buildOrchestratorRunInput(setup.input.messages);
    const callbacks = createLangfuseCallbacks({
      ...(setup.input.threadId ? { sessionId: setup.input.threadId } : {}),
      ...(setup.traceUserId ? { userId: setup.traceUserId } : {}),
      metadata: {
        interface: setup.interfaceContext?.kind ?? 'headless',
      },
    });
    const store = this.usageStore(setup);
    const threadId = setup.input.threadId;
    const tracker = typeof store?.readSessionUsage === 'function' && threadId
      ? createSessionUsageTracker({ store, threadId, onUsage,
          baseline: store.readSessionUsage(threadId) ? undefined : await this.readLegacyUsageBaseline(setup),
        }) : null;
    // Cancellation during input preparation must not start a fresh turn.
    setup.input.signal?.throwIfAborted();
    return await graph.stream(
      input,
      {
        streamMode: [...rootStreamModes],
        subgraphs: true,
        ...buildAgentGraphRunConfig(setup),
        callbacks: [...(callbacks ?? []), ...(tracker ? [tracker.callbacks] : [])],
      },
    );
  }

  private async readLegacyUsageBaseline(setup: AgentChannelSetup) {
    const messages = readSnapshotMessages(await this.getRawState(setup));
    const usage = readTuiCheckpointTokenUsage(messages);
    return messages.length ? { ...(usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }), incomplete: true } : undefined;
  }

  private async getRawState(setup: AgentChannelSetup) {
    const graph = createOrchestratorGraph(setup.graphConfig);
    return graph.getState({
      configurable: buildAgentGraphConfigurable(setup),
    });
  }

  readSessionTokenUsage(setup: AgentChannelSetup): (TokenUsageSnapshot & { scope: 'session' }) | undefined {
    const ledger = setup.input.threadId && this.usageStore(setup)?.readSessionUsage(setup.input.threadId);
    return ledger ? { ...summarizeSessionUsage(ledger), scope: 'session' } : undefined;
  }

  async readThreadState(setup: AgentChannelSetup): Promise<HostGraphThreadState> {
    const snapshot = await this.getRawState(setup);
    const values = readSnapshotValues(snapshot);
    const usage = this.readSessionTokenUsage(setup);
    return {
      ...(usage ? { sessionTokenUsage: { ...usage,
        latestInputTokens: readLatestProviderInputTokens(mainConversationMessages(readSnapshotMessages(snapshot))) ?? undefined,
        scope: 'session' as const } } : {}),
      messages: readSnapshotMessages(snapshot),
      pendingInterrupt: readPendingInterrupt(snapshot),
      currentPlan: projectCurrentPlan(values),
    };
  }

  async compactThread(setup: AgentChannelSetup): Promise<boolean> {
    const snapshot = await this.getRawState(setup);
    if (readPendingInterrupt(snapshot)) {
      throw new Error('cannot compact context while human review is pending');
    }
    // Use the queue from the same snapshot as the receipts. The Session plan
    // omits superseded items and projects in-flight work as active.
    const state: Partial<OrchestratorStateType> = snapshot.values;
    const { input, registry, graphConfig: { models } } = setup;
    const runnableConfig = {
      context: { workdir: input.context?.workdir },
      configurable: { registry, thread_id: input.threadId, allowedCapabilityNames: input.allowedCapabilityNames },
    };
    const result = await compactOrchestratorMessages({
      messages: readSnapshotMessages(snapshot),
      workItems: state.workQueue?.items,
      model: models.observe ?? models.act,
      runnableConfig,
    });
    if (result.compacted) await this.updateState(setup, { messages: result.messages });
    return result.compacted;
  }

  async updateState(
    setup: AgentChannelSetup,
    values: Partial<OrchestratorStateType>,
    asNode?: string,
  ) {
    const graph = createOrchestratorGraph(setup.graphConfig);
    return graph.updateState(
      {
        configurable: buildAgentGraphConfigurable(setup),
      },
      values,
      asNode,
    );
  }

  /** Close a stopped turn after the original stream has unwound. */
  async endRun(setup: AgentChannelSetup): Promise<AgentPlan | null> {
    const graph = createOrchestratorGraph(setup.graphConfig);
    const config = { configurable: buildAgentGraphConfigurable(setup) };
    await graph.endRun(config);
    return projectCurrentPlan((await graph.getState(config)).values);
  }

  /** A disconnect or shutdown leaves any real review intact. */
  async settleAbortedRun(setup: AgentChannelSetup): Promise<PendingInterrupt | null> {
    return readPendingInterrupt(await this.getRawState(setup));
  }
}
