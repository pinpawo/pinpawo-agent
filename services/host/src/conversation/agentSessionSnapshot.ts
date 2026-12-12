import type {
  AgentInputModality,
  AgentPlan,
  AgentRunView,
  AgentRuntimeView,
  AgentSession,
  AgentSessionSnapshot,
  AgentTimelineEntry,
} from '@pinpawo/agent-session';
import { createAgentSessionSnapshot, windowAgentTimeline } from '@pinpawo/agent-session';
import type { PendingInterruptSnapshot } from '../agent/serverChatHandler';
import type { RuntimeProjectionDeps } from '../serverTypes';
import type { TuiCheckpointMessage } from '../session/serverTuiSessions';
import { buildLocalRuntimeProjection } from '../config/configProjection';
import { readHostPackageVersion } from '../packageVersion';
import {
  missingInputModalities,
  supportsInputModalities,
} from '../config/modelProfiles';

export function buildHostSessionSnapshot(params: {
  sessionId: string;
  kind: AgentSession['kind'];
  messages: TuiCheckpointMessage[];
  deps: RuntimeProjectionDeps;
  modelProfileId?: string;
  requiredInputModalities?: readonly AgentInputModality[];
  sessionTokenUsage?: AgentSession['sessionTokenUsage'] | null;
  pendingInterrupt?: PendingInterruptSnapshot | null;
  reviewDispatchReceipt?: AgentSession['reviewDispatchReceipt'];
  /** Live local transport state; never inferred from checkpoint plan data. */
  activeRun?: Extract<AgentRunView, { state: 'running' }> | null;
  currentPlan?: AgentPlan | null;
  /** Only the newest entries; omitted, the whole timeline. */
  timelineLimit?: number;
}): AgentSessionSnapshot {
  const pendingInterrupt = params.pendingInterrupt?.pendingInterrupt ?? null;
  const runOpen = Boolean(pendingInterrupt || params.activeRun);
  // A call without a result is still open only while its run is live or paused.
  const fullTimeline = timelineFromCheckpointMessages(params.messages, runOpen);
  // An open run starts at the latest user message; a window never cuts into it.
  let runStart = runOpen ? fullTimeline.length - 1 : -1;
  while (runStart >= 0) {
    const entry = fullTimeline[runStart]!;
    if (entry.type === 'message' && entry.role === 'user') break;
    runStart -= 1;
  }
  const { timeline, timelineWindow } = params.timelineLimit === undefined
    ? { timeline: fullTimeline, timelineWindow: undefined }
    : windowAgentTimeline(fullTimeline, params.timelineLimit, runStart < 0 ? fullTimeline.length : runStart);
  const runtime = buildHostRuntimeView(
    params.deps,
    params.modelProfileId,
    params.requiredInputModalities,
  );
  const sessionTokenUsage = params.sessionTokenUsage
    ? {
        ...params.sessionTokenUsage,
        ...(params.sessionTokenUsage.contextWindow === undefined && runtime.contextWindow !== undefined
          ? { contextWindow: runtime.contextWindow }
          : {}),
      }
    : null;
  return createAgentSessionSnapshot({
    sessionId: params.sessionId,
    kind: params.kind,
    timeline,
    ...(timelineWindow ? { timelineWindow } : {}),
    activeRun: params.activeRun ?? null,
    pendingInterrupt,
    ...(params.reviewDispatchReceipt ? { reviewDispatchReceipt: { ...params.reviewDispatchReceipt } } : {}),
    ...(params.currentPlan !== undefined ? { currentPlan: params.currentPlan } : {}),
    runtime,
    ...(sessionTokenUsage ? { sessionTokenUsage } : {}),
  });
}

export function buildHostRuntimeView(
  deps: RuntimeProjectionDeps,
  modelProfileId = deps.modelProfiles.defaultProfileId,
  requiredInputModalities: readonly AgentInputModality[] = ['text'],
): AgentRuntimeView {
  const runtime = buildLocalRuntimeProjection(deps, modelProfileId);
  const supportedInputModalities = runtime.inputModalities ?? ['text'];
  const modelProfileCompatible = runtime.modelProfileAvailable
    && supportsInputModalities(
      requiredInputModalities,
      supportedInputModalities,
    );
  const compatibilityIssues = modelProfileCompatible
    ? []
    : runtime.modelProfileAvailable
      ? [
          `Session input is incompatible with this model profile: missing ${
            missingInputModalities(
              requiredInputModalities,
              supportedInputModalities,
            ).join(', ')
          }`,
        ]
      : [];
  return {
    hostVersion: readHostPackageVersion(),
    modelProfileId: runtime.modelProfileId,
    modelProfileLabel: runtime.modelProfileLabel,
    modelProfileAvailable: runtime.modelProfileAvailable,
    modelProfileCompatible,
    modelProfileIssues: [
      ...runtime.modelProfileIssues,
      ...compatibilityIssues,
    ],
    ...(runtime.model ? { model: runtime.model } : {}),
    ...(runtime.inputModalities ? {
      inputModalities: [...runtime.inputModalities],
    } : {}),
    requiredInputModalities: [...requiredInputModalities],
    toolAuthorizationMode: runtime.toolAuthorizationMode,
    autoAuthorizationSafetyLevel: runtime.autoAuthorizationSafetyLevel,
    ...(runtime.contextWindow !== undefined ? { contextWindow: runtime.contextWindow } : {}),
    ...(runtime.contextCompactionWatermarkTokens !== undefined
      ? { contextCompactionWatermarkTokens: runtime.contextCompactionWatermarkTokens }
      : {}),
    cwd: runtime.workdir,
    ...(runtime.workspaceId ? { workspaceId: runtime.workspaceId } : {}),
    ...(runtime.workspaceName ? { workspaceName: runtime.workspaceName } : {}),
    ...(runtime.workspaceRoot ? { workspaceRoot: runtime.workspaceRoot } : {}),
    ...(runtime.stateRoot ? { stateRoot: runtime.stateRoot } : {}),
  };
}

export function readHostTimelinePage(
  messages: TuiCheckpointMessage[], runOpen: boolean, before: string, limit: number,
): { entries: AgentTimelineEntry[]; omitted: number } {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid history page size.');
  const end = messages.findIndex((message, index) => checkpointEntryId(message, index) === before
    && Boolean(message.text.trim() || message.toolCalls?.length));
  if (end < 0 || messages.some((message, index) => index > end && checkpointEntryId(message, index) === before
    && Boolean(message.text.trim() || message.toolCalls?.length))) {
    throw Object.assign(new Error('History cursor is no longer available; reload the session.'), {
      code: 'history_cursor_unavailable',
    });
  }
  // The Host reads the existing checkpoint through the native graph service.
  // Walk older visible rows to count omissions, but project only this page.
  const entries: AgentTimelineEntry[] = [];
  const currentRunId = openRunId(messages, runOpen);
  let omitted = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const text = message.text.trim();
    if (!text && !message.toolCalls?.length) continue;
    if (entries.length === limit) omitted += 1;
    else entries.push(projectCheckpointEntry(message, index, text, currentRunId));
  }
  return { entries: entries.reverse(), omitted };
}

function checkpointEntryId(message: TuiCheckpointMessage, index: number): string {
  return message.id ?? `message:${index}:${message.role}`;
}

function openRunId(messages: TuiCheckpointMessage[], runOpen: boolean): string | undefined {
  // A call from any earlier run that has no result can no longer get one.
  if (runOpen) for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'user' && message.runId) return message.runId;
  }
}

function projectCheckpointEntry(
  message: TuiCheckpointMessage, index: number, text: string, currentRunId: string | undefined,
): AgentTimelineEntry {
  const toolCalls = message.toolCalls?.map(call => call.status === 'running' && !(currentRunId && message.runId === currentRunId)
    ? { ...call, status: 'interrupted' as const } : call);
  return {
    id: checkpointEntryId(message, index),
    type: 'message',
    role: message.role,
    text,
    ...(message.resultReferences?.length ? { resultReferences: message.resultReferences } : {}),
    ...(message.deliverables?.length ? { deliverables: message.deliverables } : {}),
    ...(toolCalls?.length ? { toolCalls } : {}),
    status: 'completed',
    ...(message.createdAt ? { createdAt: message.createdAt } : {}),
  };
}

function timelineFromCheckpointMessages(messages: TuiCheckpointMessage[], runOpen: boolean): AgentTimelineEntry[] {
  const currentRunId = openRunId(messages, runOpen);
  return messages.flatMap((message, index) => {
    const text = message.text.trim();
    return text || message.toolCalls?.length ? [projectCheckpointEntry(message, index, text, currentRunId)] : [];
  });
}
