import { resolve } from 'node:path';
import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type {
  AgentInputModality,
  AgentLocalAttachment,
  AgentPlan,
  ReviewSubmission,
} from '@pinpawo/agent-session';
import {
  readAgentMessageCreatedAt,
  readCapabilityExecutions,
  readLatestProviderInputTokens,
  readMessagesTokenUsage,
  mainConversationMessages,
  readMessageText,
  type PendingInterrupt,
  type ReviewSpec,
  type TokenUsageSnapshot,
} from '@pinpawo/pet-agent';
import { createCapabilityDiagnosticReporter } from '../agent/agentRegistryPreparation';
import {
  buildChatSetup,
} from '../agent/buildChatSetup';
import { HostGraphService } from '../agent/agentGraphService';
import { loadAgentContext } from '../contextLoader';
import { FileSaver } from '../fileSaver';
import type { ServerDeps } from '../serverTypes';
import {
  createAdmittedLocalChatHumanMessage,
  createLocalChatHumanMessage,
  readLocalChatDisplayText,
} from '../agent/chatMessageInput';
import { ImageAttachmentAdmission } from '../agent/attachmentAdmission';
import type { HostRuntimeConfig } from '../config/runtimeConfig';
import {
  createTuiSession,
  ensureDispatchSession,
  createTuiSessionForThread,
  ensureActiveTuiSession,
  listTuiSessions,
  loadTuiSessionState,
  resumeTuiSession,
  saveTuiSessionState,
  setTuiSessionPendingDispatch,
  updateTuiSessionModelProfile,
  updateTuiSessionSummary,
  type TuiSessionPendingDispatch,
  type TuiSessionRecord,
  type TuiSessionState,
} from './tuiSessionRegistry';


import {
  readTuiCheckpointInputModalities,
  readTuiCheckpointMessages,
  readTuiCheckpointTokenUsage,
  summarizeTuiCheckpointMessages,
  type TuiCheckpointMessage,
} from '../conversation/transcriptProjection';

// Transcript projection belongs to Conversation; re-exported here so existing
// importers of this module keep working while the domains settle.
export {
  readTuiCheckpointMessages,
  readTuiCheckpointInputModalities,
  readTuiCheckpointTokenUsage,
  summarizeTuiCheckpointMessages,
  type TuiCheckpointMessage,
} from '../conversation/transcriptProjection';

export type ActivePendingInterrupt = PendingInterrupt & {
  sessionId: string;
  runId?: string;
};

export type TuiCheckpointPoint = {
  sessionId: string;
  modelProfileId: string;
  requiredInputModalities: AgentInputModality[];
  messages: TuiCheckpointMessage[];
  sessionTokenUsage: (TokenUsageSnapshot & { scope: 'session' }) | null;
  pendingInterrupt: ActivePendingInterrupt | null;
  currentPlan: AgentPlan | null;
};

export type TuiSessionCheckpointer = BaseCheckpointSaver & Pick<FileSaver, 'deleteThread'>;
type TuiSessionGraphService = Pick<HostGraphService, 'readThreadState'>;


export class ServerTuiSessionService {
  private readonly state: TuiSessionState;
  private readonly saveState: (state: TuiSessionState) => void;
  private readonly checkpointer: TuiSessionCheckpointer;
  private readonly graphService: TuiSessionGraphService;
  private readonly loadContext: typeof loadAgentContext;
  private readonly defaultModelProfileId: string;
  private readonly imageAdmission = new ImageAttachmentAdmission();
  private readonly reportCapabilityDiagnostics = createCapabilityDiagnosticReporter();

  constructor(options: {
    state?: TuiSessionState;
    saveState?: (state: TuiSessionState) => void;
    checkpointer?: TuiSessionCheckpointer;
    graphService?: TuiSessionGraphService;
    loadContext?: typeof loadAgentContext;
    runtimeConfig: HostRuntimeConfig;
    sessionStatePath?: string;
    checkpointPath?: string;
    defaultModelProfileId: string;
  }) {
    const runtimeConfig = options.runtimeConfig;
    const sessionStatePath = options.sessionStatePath ?? runtimeConfig.tuiSessionPath;
    this.defaultModelProfileId = options.defaultModelProfileId;
    this.state = options.state ?? loadTuiSessionState(sessionStatePath);
    this.saveState = options.saveState ?? ((state) => saveTuiSessionState(state, sessionStatePath));
    this.checkpointer = options.checkpointer ?? new FileSaver(
      options.checkpointPath ?? runtimeConfig.tuiCheckpointPath,
    );
    this.graphService = options.graphService ?? new HostGraphService();
    this.loadContext = options.loadContext ?? loadAgentContext;
  }

  getActiveSession(petId: string) {
    const session = ensureActiveTuiSession(
      this.state,
      petId,
      this.defaultModelProfileId,
    );
    this.save();
    return session;
  }

  hasActiveSession(petId: string): boolean {
    const activeId = this.state.activeSessionIds[petId];
    return Boolean(activeId && this.state.sessions[activeId]?.petId === petId);
  }

  adoptInitialThread(petId: string, threadId: string) {
    if (this.hasActiveSession(petId)) {
      return this.getActiveSession(petId);
    }
    const session = createTuiSessionForThread(
      this.state,
      petId,
      this.defaultModelProfileId,
      threadId,
    );
    this.save();
    return session;
  }

  getChatThreadId(petId: string) {
    return this.getActiveSession(petId).threadId;
  }

  getActiveSessionId(petId: string) {
    return this.getActiveSession(petId).id;
  }

  /** The active session's id as recorded, without ensuring or saving one. */
  peekActiveSessionId(petId: string): string | null {
    const activeId = this.state.activeSessionIds[petId];
    return activeId && this.state.sessions[activeId]?.petId === petId ? activeId : null;
  }

  getSession(petId: string, sessionId: string) {
    const session = this.state.sessions[sessionId];
    return session?.petId === petId ? session : null;
  }

  findSessionByThread(petId: string, threadId: string | undefined) {
    if (!threadId) return null;
    return Object.values(this.state.sessions)
      .find((session) => session.petId === petId && session.threadId === threadId) ?? null;
  }

  setReviewSubmission(sessionId: string, submission: ReviewSubmission) {
    const previous = this.state.sessions[sessionId];
    if (!previous) throw new Error('session not found');
    const last = previous.reviewSubmission;
    if (submission.status === 'admitted') {
      if (last && (last.status === 'admitted' || last.status === 'unknown'
        || last.requestId === submission.requestId
        || (last.status === 'consumed' && last.interruptId === submission.interruptId))) {
        throw new Error('Review already submitted.');
      }
    } else if (last?.status !== 'admitted' || last.requestId !== submission.requestId
        || last.interruptId !== submission.interruptId) {
      throw new Error('Review settlement does not match admission.');
    }
    this.state.sessions[sessionId] = { ...previous, reviewSubmission: { ...submission } };
    try { this.save(); }
    catch (error) {
      // No admission without a durable fence. If settlement cannot be saved,
      // the on-disk admission stays blocked and this resident must agree.
      this.state.sessions[sessionId] = submission.status === 'admitted'
        ? previous
        : { ...previous, reviewSubmission: { ...submission, status: 'unknown' } };
      throw error;
    }
  }

  /** Only a fresh interactive turn can give a resident Session standalone ownership. */
  bindStandaloneRun(sessionId: string, runId: string) {
    const previous = this.state.sessions[sessionId];
    if (!previous || !runId) throw new Error('Standalone run requires a Session and run id.');
    const { pendingDispatch: _previousDispatch, ...rest } = previous;
    this.state.sessions[sessionId] = { ...rest, standaloneRunId: runId };
    try { this.save(); }
    catch (error) {
      this.state.sessions[sessionId] = previous;
      throw error;
    }
  }

  setPendingDispatch(sessionId: string, pendingDispatch: TuiSessionPendingDispatch | null) {
    const previous = this.state.sessions[sessionId];
    if (!previous) throw new Error('session not found');
    setTuiSessionPendingDispatch(this.state, sessionId, pendingDispatch);
    try { this.save(); }
    catch (error) {
      this.state.sessions[sessionId] = previous;
      throw error;
    }
  }

  ensureDispatchSession(petId: string, sessionId: string, create = false) {
    const previous = this.state.sessions[sessionId];
    const record = ensureDispatchSession(this.state, petId, sessionId, this.defaultModelProfileId, create);
    try { this.save(); }
    catch (error) {
      if (!previous) delete this.state.sessions[sessionId];
      throw error;
    }
    return record;
  }

  buildSessionSetup(deps: ServerDeps, ctx: Awaited<ReturnType<typeof loadAgentContext>>, sessionId: string) {
    const session = this.getSession(deps.petId, sessionId);
    if (!session) throw new Error('Target session does not exist or belongs to another Pet.');
    return this.buildChatSetup(deps, ctx, session.threadId);
  }

  createNewSession(petId: string) {
    const previous = this.getActiveSession(petId);
    const next = createTuiSession(
      this.state,
      petId,
      this.defaultModelProfileId,
    );
    try { this.save(); }
    catch (error) {
      delete this.state.sessions[next.id];
      this.state.activeSessionIds[petId] = previous.id;
      throw error;
    }
    return next;
  }

  /**
   * Resolve which session an execution runs in, then hand assembly to agent.
   *
   * Session's part is identity only — thread, selected model, start time.
   * Assembling the graph belongs to agent, which is why the work below lives
   * in agent/buildChatSetup rather than here.
   */
  buildChatSetup(
    deps: ServerDeps,
    ctx: Awaited<ReturnType<typeof loadAgentContext>>,
    threadId = this.getChatThreadId(deps.petId),
    modelProfileIdOverride?: string,
  ) {
    const session = Object.values(this.state.sessions)
      .find((candidate) => candidate.threadId === threadId)
      ?? this.getActiveSession(deps.petId);
    return buildChatSetup({
      deps,
      context: ctx,
      session: {
        threadId,
        modelProfileId: modelProfileIdOverride ?? session.modelProfileId,
        startedAt: session.createdAt,
      },
      checkpointer: this.checkpointer,
      reportCapabilityDiagnostics: this.reportCapabilityDiagnostics,
    });
  }

  async createUserMessage(
    deps: ServerDeps,
    message: string,
    attachments: readonly AgentLocalAttachment[],
  ) {
    if (attachments.length === 0) {
      return createLocalChatHumanMessage(message);
    }
    const session = this.getActiveSession(deps.petId);
    const profile = deps.modelProfiles.resolve(session.modelProfileId);
    const admitted = await this.imageAdmission.admit(attachments, {
      allowImages: (profile.inputModalities ?? ['text']).includes('image'),
    });
    // Nothing is recorded here: the admitted image blocks live in the message
    // itself, so the session's modalities are read back off the transcript.
    return createAdmittedLocalChatHumanMessage(message, admitted);
  }

  selectModelProfile(
    petId: string,
    sessionId: string,
    modelProfileId: string,
  ) {
    const session = this.state.sessions[sessionId];
    if (!session || session.petId !== petId) {
      throw new Error('session not found');
    }
    if (this.state.activeSessionIds[petId] !== sessionId) {
      throw new Error('model selection requires the active session');
    }
    const updated = updateTuiSessionModelProfile(
      this.state,
      sessionId,
      modelProfileId,
    );
    if (!updated) {
      throw new Error('session not found');
    }
    try {
      this.save();
    } catch (error) {
      this.state.sessions[sessionId] = session;
      throw error;
    }
    return updated;
  }

  private async readSessionThreadState(deps: ServerDeps, session: TuiSessionRecord) {
    const ctx = await this.loadContext(deps.petId);
    let checkpointReaderProfileId = session.modelProfileId;
    try {
      deps.modelProfiles.resolve(checkpointReaderProfileId);
    } catch {
      // Reading a checkpoint does not invoke a model. Build a readable graph
      // with the valid host default so an unavailable session can still be
      // resumed, inspected, and repaired by an explicit model selection.
      checkpointReaderProfileId = deps.modelProfiles.defaultProfileId;
    }
    const setup = this.buildChatSetup(
      deps,
      ctx,
      session.threadId,
      checkpointReaderProfileId,
    );
    return this.graphService.readThreadState(setup);
  }

  async readSessionCheckpointPoint(
    deps: ServerDeps,
    session: TuiSessionRecord,
  ): Promise<TuiCheckpointPoint> {
    const state = await this.readSessionThreadState(deps, session);
    return {
      sessionId: session.id,
      modelProfileId: session.modelProfileId,
      requiredInputModalities: readTuiCheckpointInputModalities(state.messages),
      messages: readTuiCheckpointMessages(state.messages),
      sessionTokenUsage: state.sessionTokenUsage ?? readTuiCheckpointTokenUsage(state.messages),
      pendingInterrupt: state.pendingInterrupt ? { sessionId: session.id, ...state.pendingInterrupt } : null,
      currentPlan: state.currentPlan,
    };
  }

  async readSessionCheckpointMessages(
    deps: ServerDeps,
    session: TuiSessionRecord,
  ) {
    return (await this.readSessionCheckpointPoint(deps, session)).messages;
  }

  updateSessionSummaryFromCheckpoint(
    session: TuiSessionRecord,
    messages: TuiCheckpointMessage[],
  ) {
    updateTuiSessionSummary(this.state, session.id, summarizeTuiCheckpointMessages(messages));
    this.save();
  }

  async refreshActiveSessionSummary(deps: ServerDeps) {
    try {
      const session = this.getActiveSession(deps.petId);
      const messages = await this.readSessionCheckpointMessages(deps, session);
      this.updateSessionSummaryFromCheckpoint(session, messages);
    } catch (err) {
      console.warn('[chat-host] failed to refresh TUI session summary:', err instanceof Error ? err.message : err);
    }
  }

  async refreshSessionSummary(deps: ServerDeps, session: TuiSessionRecord) {
    try {
      const messages = await this.readSessionCheckpointMessages(deps, session);
      this.updateSessionSummaryFromCheckpoint(session, messages);
    } catch (err) {
      console.warn('[chat-host] failed to refresh session summary:', err instanceof Error ? err.message : err);
    }
  }

  async readActivePendingInterrupt(deps: ServerDeps): Promise<ActivePendingInterrupt | null> {
    return this.readSessionPendingInterrupt(deps, this.getActiveSession(deps.petId));
  }

  async readSessionPendingInterrupt(
    deps: ServerDeps,
    session: TuiSessionRecord,
  ): Promise<ActivePendingInterrupt | null> {
    const { pendingInterrupt, runId } = await this.readSessionThreadState(deps, session);
    return pendingInterrupt ? { sessionId: session.id, ...pendingInterrupt, ...(runId ? { runId } : {}) } : null;
  }

  async readActiveCheckpointPoint(deps: ServerDeps) {
    const session = this.getActiveSession(deps.petId);
    const checkpoint = await this.readSessionCheckpointPoint(deps, session);
    updateTuiSessionSummary(
      this.state,
      session.id,
      summarizeTuiCheckpointMessages(checkpoint.messages, session.updatedAt),
    );
    this.save();
    return checkpoint;
  }

  async listSessions(deps: ServerDeps) {
    const sessions = listTuiSessions(this.state, deps.petId);
    const enriched = await Promise.all(sessions.map(async (session) => {
      const messages = await this.readSessionCheckpointMessages(deps, session);
      const summary = summarizeTuiCheckpointMessages(messages, session.updatedAt);
      return { ...session, ...summary };
    }));
    return enriched.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt.localeCompare(a.updatedAt));
  }

  async resumeSession(deps: ServerDeps, sessionId: string) {
    const candidate = this.state.sessions[sessionId];
    if (!candidate || candidate.petId !== deps.petId) {
      throw new Error('session not found');
    }
    const checkpoint = await this.readSessionCheckpointPoint(deps, candidate);
    const previousActiveId = this.state.activeSessionIds[deps.petId];
    const previous = this.state.sessions[sessionId];
    const session = resumeTuiSession(this.state, deps.petId, sessionId);
    if (!session) {
      throw new Error('session not found');
    }
    updateTuiSessionSummary(
      this.state,
      session.id,
      summarizeTuiCheckpointMessages(checkpoint.messages, session.updatedAt),
    );
    // One write for both the active switch and the summary; a failed write leaves neither.
    try { this.save(); }
    catch (error) {
      if (previous) this.state.sessions[sessionId] = previous;
      if (previousActiveId === undefined) delete this.state.activeSessionIds[deps.petId];
      else this.state.activeSessionIds[deps.petId] = previousActiveId;
      throw error;
    }
    return {
      session: {
        ...(this.state.sessions[session.id] ?? session),
        // Report what the restored transcript actually holds, not the value
        // the record was persisted with.
        requiredInputModalities: checkpoint.requiredInputModalities,
        active: true,
      },
      messages: checkpoint.messages,
      sessionTokenUsage: checkpoint.sessionTokenUsage,
      pendingInterrupt: checkpoint.pendingInterrupt,
      currentPlan: checkpoint.currentPlan,
    };
  }

  private save() {
    this.saveState(this.state);
  }
}
