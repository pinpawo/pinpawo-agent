import { copyFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { AgentInputModality } from '@pinpawo/agent-session';
import type { ReviewDispatchReceipt } from '../host/contracts';
import { parseReviewDispatchReceipt } from '../host/reviewDispatch';
import { atomicWriteFile } from '../atomicFile';
import { buildTuiChatThreadId } from '../chatInterface';
import type { PetInvocationScope } from '../host/petInvocationContext';
import type { AgentInvocationHint, SystemPromptSection } from '@pinpawo/pet-agent';
import { snapshotInvocationContext } from '../host/invocationSystemContext';

export type TuiSessionRecord = {
  id: string;
  petId: string;
  suffix: string;
  threadId: string;
  modelProfileId: string;
  requiredInputModalities: AgentInputModality[];
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  /** Positive proof of an interactive root, never inferred from an absent Dispatch. */
  standaloneRunId?: string;
  /** Original Dispatch context bound before invoking the native graph. */
  pendingDispatch?: TuiSessionPendingDispatch;
  /** Latest Dispatch receipt, stored with its Session for atomic ownership transfer. */
  reviewDispatchReceipt?: ReviewDispatchReceipt;
};

/**
 * A dispatch stopped on a review belongs to whoever resumes that review. The
 * session keeps it beside its pending interrupt: resuming the same interrupt
 * continues the Session in the original scope under a new dispatch identity.
 */
export type TuiSessionPendingDispatch = (
  | { runId: string; interruptId?: string }
  | { runId?: never; interruptId: string }
) & {
  dispatchId: string;
  request: string;
  scope?: PetInvocationScope;
  sourceMessageId?: string;
  systemPromptSections?: readonly SystemPromptSection[];
  hint?: AgentInvocationHint;
};

export type TuiSessionState = {
  version: 4;
  activeSessionIds: Record<string, string>;
  sessions: Record<string, TuiSessionRecord>;
};

export type TuiSessionSummaryInput = {
  title?: string;
  messageCount?: number;
  updatedAt?: string;
};

export function createEmptyTuiSessionState(): TuiSessionState {
  return {
    version: 4,
    activeSessionIds: {},
    sessions: {},
  };
}

/**
 * Only a missing file starts empty without notice. A file that cannot be read
 * whole (bad JSON, another version, dropped records) is copied aside before
 * the empty or partial state can be saved over it.
 */
export function loadTuiSessionState(
  filePath: string,
): TuiSessionState {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isMissingFile(error)) return createEmptyTuiSessionState();
    throw error;
  }
  let parsed: ParsedTuiSessionState;
  try {
    parsed = parseTuiSessionState(JSON.parse(raw) as unknown);
  } catch {
    parsed = { state: createEmptyTuiSessionState(), complete: false };
  }
  if (!parsed.complete) {
    const backupPath = `${filePath}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(filePath, backupPath);
    console.warn(`[chat-host] TUI session registry ${filePath} was not fully readable; kept the original at ${backupPath}`);
  }
  return parsed.state;
}

export function saveTuiSessionState(
  state: TuiSessionState,
  filePath: string,
) {
  atomicWriteFile(filePath, JSON.stringify(state, null, 2));
}

export function ensureActiveTuiSession(
  state: TuiSessionState,
  petId: string,
  defaultModelProfileId: string,
  now = new Date(),
) {
  const activeId = state.activeSessionIds[petId];
  const active = activeId ? state.sessions[activeId] : undefined;
  if (active?.petId === petId) return active;
  return createTuiSession(state, petId, defaultModelProfileId, now);
}

/** Reserve an identity without selecting or creating a session. */
export function allocatePetSessionId(petId: string): string {
  return `${petId}:${randomUUID().slice(0, 8)}`;
}

/** Register a reserved dispatch session without changing the TUI selection. */
export function ensureDispatchSession(state: TuiSessionState, petId: string,
  sessionId: string, defaultModelProfileId: string, create = false): TuiSessionRecord {
  const existing = state.sessions[sessionId];
  if (existing) {
    if (existing.petId !== petId) throw new Error('Session belongs to another Pet.');
    return existing;
  }
  if (!create) throw new Error('Target session no longer exists; binding must be repaired explicitly.');
  const suffix = sessionId.slice(petId.length + 1);
  if (!sessionId.startsWith(`${petId}:`) || !/^[a-f0-9]{8}$/.test(suffix)) {
    throw new Error('Invalid reserved Pet session identity.');
  }
  const timestamp = new Date().toISOString();
  const record: TuiSessionRecord = {
    id: sessionId, petId, suffix, threadId: buildTuiChatThreadId({ petId, sessionSuffix: suffix }),
    modelProfileId: defaultModelProfileId, requiredInputModalities: ['text'],
    title: '新会话', messageCount: 0, createdAt: timestamp, updatedAt: timestamp,
  };
  state.sessions[sessionId] = record;
  return record;
}

export function createTuiSession(
  state: TuiSessionState,
  petId: string,
  defaultModelProfileId: string,
  now = new Date(),
) {
  const suffix = randomUUID().slice(0, 8);
  const id = `${petId}:${suffix}`;
  const timestamp = now.toISOString();
  const record: TuiSessionRecord = {
    id,
    petId,
    suffix,
    threadId: buildTuiChatThreadId({ petId, sessionSuffix: suffix }),
    modelProfileId: defaultModelProfileId,
    requiredInputModalities: ['text'],
    title: '新会话',
    messageCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  state.sessions[id] = record;
  state.activeSessionIds[petId] = id;
  return record;
}

/**
 * Adopt an existing durable thread into the Agent Session registry.
 *
 * This is intentionally thread-format agnostic: a checkpoint identity is an
 * opaque Host/runtime concern. New sessions still use buildTuiChatThreadId(),
 * while a Host migration can preserve an older thread without copying or
 * reinterpreting its checkpoint.
 */
export function createTuiSessionForThread(
  state: TuiSessionState,
  petId: string,
  defaultModelProfileId: string,
  threadId: string,
  now = new Date(),
) {
  if (!threadId.trim()) {
    throw new Error('Cannot adopt an empty Agent Session thread id.');
  }
  const suffix = randomUUID().slice(0, 8);
  const id = `${petId}:${suffix}`;
  const timestamp = now.toISOString();
  const record: TuiSessionRecord = {
    id,
    petId,
    suffix,
    threadId,
    modelProfileId: defaultModelProfileId,
    requiredInputModalities: ['text'],
    title: '已恢复会话',
    messageCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  state.sessions[id] = record;
  state.activeSessionIds[petId] = id;
  return record;
}

export function resumeTuiSession(
  state: TuiSessionState,
  petId: string,
  sessionId: string,
) {
  const record = state.sessions[sessionId];
  if (!record || record.petId !== petId) return null;
  state.activeSessionIds[petId] = record.id;
  return record;
}

export function listTuiSessions(state: TuiSessionState, petId: string) {
  const activeId = state.activeSessionIds[petId];
  return Object.values(state.sessions)
    .filter((session) => session.petId === petId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((session) => ({
      ...session,
      active: session.id === activeId,
    }));
}

export function updateTuiSessionSummary(
  state: TuiSessionState,
  sessionId: string,
  summary: TuiSessionSummaryInput,
) {
  const record = state.sessions[sessionId];
  if (!record) return null;
  const next: TuiSessionRecord = {
    ...record,
    title: summary.title?.trim() || record.title,
    messageCount: summary.messageCount ?? record.messageCount,
    updatedAt: summary.updatedAt ?? record.updatedAt,
  };
  state.sessions[sessionId] = next;
  return next;
}

export function updateTuiSessionModelProfile(
  state: TuiSessionState,
  sessionId: string,
  modelProfileId: string,
) {
  const record = state.sessions[sessionId];
  if (!record) return null;
  const next: TuiSessionRecord = {
    ...record,
    modelProfileId,
    updatedAt: new Date().toISOString(),
  };
  state.sessions[sessionId] = next;
  return next;
}

export function setTuiSessionPendingDispatch(
  state: TuiSessionState,
  sessionId: string,
  pendingDispatch: TuiSessionPendingDispatch | null,
) {
  const record = state.sessions[sessionId];
  if (!record) return null;
  const { pendingDispatch: _previous, standaloneRunId: _standalone, ...rest } = record;
  const next: TuiSessionRecord = pendingDispatch ? { ...rest, pendingDispatch } : rest;
  state.sessions[sessionId] = next;
  return next;
}

type ParsedTuiSessionState = {
  state: TuiSessionState;
  /** False when anything in the file was not understood and was left out. */
  complete: boolean;
};

function parseTuiSessionState(value: unknown): ParsedTuiSessionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { state: createEmptyTuiSessionState(), complete: false };
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 4) return { state: createEmptyTuiSessionState(), complete: false };

  const state = createEmptyTuiSessionState();
  let complete = true;
  const activeSessionIds = readRecord(record.activeSessionIds);
  const sessions = readRecord(record.sessions);
  if ((record.activeSessionIds !== undefined && !activeSessionIds)
    || (record.sessions !== undefined && !sessions)) {
    complete = false;
  }
  for (const [petId, sessionId] of Object.entries(activeSessionIds ?? {})) {
    if (typeof sessionId === 'string' && sessionId) {
      state.activeSessionIds[petId] = sessionId;
    } else {
      complete = false;
    }
  }
  for (const [sessionId, rawSession] of Object.entries(sessions ?? {})) {
    const parsed = parseSessionRecord(sessionId, rawSession);
    if (parsed) state.sessions[parsed.id] = parsed;
    // A dropped pendingDispatch loses the dispatch identity just as a dropped record would.
    const droppedPendingDispatch = readRecord(rawSession)?.pendingDispatch !== undefined && !parsed?.pendingDispatch;
    if (!parsed || droppedPendingDispatch) complete = false;
  }
  for (const [petId, activeId] of Object.entries(state.activeSessionIds)) {
    if (!state.sessions[activeId] || state.sessions[activeId]?.petId !== petId) {
      delete state.activeSessionIds[petId];
    }
  }
  return { state, complete };
}

function parseSessionRecord(id: string, value: unknown): TuiSessionRecord | null {
  const record = readRecord(value);
  if (!record) return null;
  const recordId = readString(record.id);
  const petId = readString(record.petId);
  const suffix = readString(record.suffix);
  const threadId = readString(record.threadId);
  const modelProfileId = readString(record.modelProfileId);
  const requiredInputModalities = readInputModalities(record.requiredInputModalities);
  const title = readString(record.title);
  const messageCount = readNonNegativeInteger(record.messageCount);
  const createdAt = readString(record.createdAt);
  const updatedAt = readString(record.updatedAt);
  const pendingDispatch = record.standaloneRunId === undefined ? readPendingDispatch(record.pendingDispatch) : null;
  const standaloneRunId = readString(record.standaloneRunId);
  // Never let an invalid or contradictory Dispatch record become standalone.
  const standalone = record.pendingDispatch === undefined && standaloneRunId ? { standaloneRunId } : {};
  // One-way import of the earlier draft's receipt, never two authorities.
  if (record.reviewDispatchReceipt !== undefined && record.reviewSubmission !== undefined) return null;
  const stored = record.reviewDispatchReceipt === undefined ? record.reviewSubmission : record.reviewDispatchReceipt;
  const reviewDispatchReceipt = stored === undefined ? undefined : parseReviewDispatchReceipt(stored);
  // Never drop a malformed fence and silently reopen a review.
  if (reviewDispatchReceipt === null) return null;
  // A restart cannot tell how far an admitted resume got.
  if (reviewDispatchReceipt?.status === 'admitted') reviewDispatchReceipt.status = 'unknown';
  if (
    !recordId
    || recordId !== id
    || !petId
    || !suffix
    || recordId !== `${petId}:${suffix}`
    || !threadId
    || !modelProfileId
    || !requiredInputModalities
    || !title
    || messageCount === null
    || !createdAt
    || !updatedAt
  ) {
    return null;
  }
  return {
    id: recordId,
    petId,
    suffix,
    threadId,
    modelProfileId,
    requiredInputModalities,
    title,
    messageCount,
    createdAt,
    updatedAt,
    ...(pendingDispatch ? { pendingDispatch } : standalone),
    ...(reviewDispatchReceipt ? { reviewDispatchReceipt } : {}),
  };
}

function readPendingDispatch(value: unknown): TuiSessionPendingDispatch | null {
  const record = readRecord(value);
  if (!record) return null;
  const runId = readString(record.runId);
  const interruptId = readString(record.interruptId);
  const dispatchId = readString(record.dispatchId);
  const request = readString(record.request);
  const scope = record.scope === undefined ? undefined : readRecord(record.scope);
  const namespace = readString(scope?.namespace);
  const scopeId = readString(scope?.id);
  if ((!runId && !interruptId) || (record.runId !== undefined && !runId)
    || (record.interruptId !== undefined && !interruptId) || !dispatchId || request === null || scope === null
    || (scope && (!namespace || !scopeId))) {
    return null;
  }
  const sourceMessageId = namespace === 'channel' ? readString(record.sourceMessageId) : null;
  let invocationContext;
  try {
    invocationContext = snapshotInvocationContext({
      ...(record.systemPromptSections !== undefined ? { systemPromptSections: record.systemPromptSections } : {}),
      ...(record.hint !== undefined ? { hint: record.hint } : {}),
    });
  } catch { return null; }
  return {
    ...(runId ? { runId, ...(interruptId ? { interruptId } : {}) } : { interruptId: interruptId! }),
    dispatchId,
    request,
    ...(namespace && scopeId ? { scope: { namespace, id: scopeId } } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...invocationContext,
  };
}

function readInputModalities(value: unknown): AgentInputModality[] | null {
  if (
    !Array.isArray(value)
    || value.length === 0
    || value[0] !== 'text'
    || !value.every((item) => item === 'text' || item === 'image' || item === 'file')
  ) {
    return null;
  }
  return [...new Set(value)] as AgentInputModality[];
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown) {
  return typeof value === 'string' ? value : null;
}

function readNonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function isMissingFile(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
