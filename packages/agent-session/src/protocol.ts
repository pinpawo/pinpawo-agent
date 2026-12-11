import {
  parseArtifactUri,
  parseDeliverables,
  type Deliverable,
  isOperationBlock,
  isToolAuthorizationMode,
  isToolAuthorizationSafetyLevel,
  type JsonObject as ContractJsonObject,
  type ToolAuthorizationMode,
  type ToolAuthorizationSafetyLevel,
} from '@pinpawo/agent-contracts';
import { parsePendingInterruptProjection } from './review';
import { parseResultReferences } from './resultReferences';
import type {
  AgentErrorDiagnostics,
  AgentOperationRaw,
  AgentOperationPhase,
  AgentRuntimeEvent,
} from './events';
import { isAgentErrorNotice, parseAgentNotice } from './notice';
import type { AgentErrorCode, AgentErrorNotice, AgentNoticeFields } from './notice';
import {
  AGENT_TIMELINE_LIMIT_MAX,
  type AgentInputModality,
  type AgentModelProfileSummary,
  type AgentSessionSummary,
} from './domain';
import type {
  AgentSessionSnapshot,
  JsonObject,
} from './snapshot';
import { isJsonValue } from './snapshot';
import {
  parseAgentSessionSnapshot,
  parseAgentSessionSummary,
} from './parser';
import {
  isAgentToolCallStatus,
  parseAgentMessageToolCalls,
  parseAgentPlan,
  parseAgentTokenUsageSnapshot,
} from './validation';
import {
  AGENT_LOCAL_ATTACHMENT_LIMIT,
  type AgentLocalAttachment,
} from './localAttachments';

export type ChatRequestMessage = {
  type: 'chat_request';
  requestId: string;
  message: string;
  attachments?: AgentLocalAttachment[];
};

export type RunInterruptMessage = {
  type: 'run.interrupt';
  requestId: string;
};

/**
 * Continue a pending interrupt by id. The `value` shape is owned by the
 * interrupt's kind and is not interpreted between here and the Runtime.
 */
export type InterruptResumeMessage = {
  type: 'interrupt.resume';
  requestId: string;
  interruptId: string;
  value: ContractJsonObject;
};

export type NewSessionMessage = {
  type: 'new_session';
};

export type RuntimeConfigUpdateMessage = {
  type: 'runtime_config.update';
  requestId: string;
  toolAuthorizationMode: ToolAuthorizationMode;
  autoAuthorizationSafetyLevel: ToolAuthorizationSafetyLevel;
};

export type SessionSnapshotGetMessage = {
  type: 'session.snapshot.get';
  requestId: string;
  /** Return only the newest entries; omitted, the whole timeline. */
  timelineLimit?: number;
};

export type SessionListMessage = {
  type: 'session.list';
  requestId: string;
};

export type SessionNewMessage = {
  type: 'session.new';
  requestId: string;
};

export type SessionResumeMessage = {
  type: 'session.resume';
  requestId: string;
  sessionId: string;
  /** Return only the newest entries; omitted, the whole timeline. */
  timelineLimit?: number;
};

/** TUI v2-only explicit request to summarize older checkpointed context. */
export type SessionCompactMessage = {
  type: 'session.compact';
  requestId: string;
  sessionId: string;
};

export type ModelListMessage = {
  type: 'model.list';
  requestId: string;
  sessionId: string;
};

export type ModelSelectMessage = {
  type: 'model.select';
  requestId: string;
  sessionId: string;
  modelProfileId: string;
};

export type LocalArtifactDownloadMessage = {
  type: 'artifact.download';
  requestId: string;
  uri: string;
};

/** Only carried by local Agent Session transports, never a remote filesystem path. */
export type LocalArtifactServerMessage =
  | { type: 'artifact.download.result'; requestId: string; path: string }
  | { type: 'artifact.download.error'; requestId: string; message: string };

export type AgentClientMessage =
  | LocalArtifactDownloadMessage
  | ChatRequestMessage
  | RunInterruptMessage
  | InterruptResumeMessage
  | NewSessionMessage
  | RuntimeConfigUpdateMessage
  | SessionSnapshotGetMessage
  | SessionListMessage
  | SessionNewMessage
  | SessionResumeMessage
  | SessionCompactMessage
  | ModelListMessage
  | ModelSelectMessage
  | { type: 'ping' };

export type AgentRuntimeEventEnvelope = {
  type: 'event';
  requestId: string;
  event: AgentRuntimeEvent;
};

export type AgentControlServerMessage =
  | { type: 'pong' }
  | {
      type: 'runtime_config.result';
      requestId: string;
      toolAuthorizationMode: ToolAuthorizationMode;
      autoAuthorizationSafetyLevel: ToolAuthorizationSafetyLevel;
    }
  | ({
      type: 'runtime_config.error';
      requestId: string;
      message: string;
    } & AgentNoticeFields<AgentErrorCode>)
  | { type: 'interrupting'; requestId: string; message?: string };

export type AgentSessionServerMessage =
  | {
      type: 'session.snapshot.result';
      requestId: string;
      snapshot: AgentSessionSnapshot;
    }
  | {
      type: 'session.list.result';
      requestId: string;
      sessions: AgentSessionSummary[];
    }
  | {
      type: 'session.new.result';
      requestId: string;
      session: AgentSessionSummary;
      snapshot: AgentSessionSnapshot;
    }
  | {
      type: 'session.resume.result';
      requestId: string;
      session: AgentSessionSummary;
      snapshot: AgentSessionSnapshot;
    }
  | {
      type: 'session.compact.result';
      requestId: string;
      compacted: boolean;
      snapshot: AgentSessionSnapshot;
    }
  | ({
      type: 'session.error';
      requestId: string;
      operation: 'snapshot' | 'list' | 'new' | 'resume' | 'compact';
      message: string;
    } & AgentNoticeFields<AgentErrorCode>);

export type AgentModelServerMessage =
  | {
      type: 'model.list.result';
      requestId: string;
      sessionId: string;
      defaultProfileId: string;
      selectedProfileId: string;
      requiredInputModalities: AgentInputModality[];
      profiles: AgentModelProfileSummary[];
    }
  | {
      type: 'model.select.result';
      requestId: string;
      sessionId: string;
      selectedProfileId: string;
      snapshot: AgentSessionSnapshot;
    }
  | {
      type: 'model.select.error';
      requestId: string;
      sessionId: string;
      modelProfileId?: string;
      code:
        | 'session_not_found'
        | 'session_not_active'
        | 'run_active'
        | 'review_pending'
        | 'profile_unavailable'
        | 'profile_incompatible'
        | 'selection_failed';
      message: string;
    };

export type AgentServerMessage =
  | AgentRuntimeEventEnvelope
  | AgentControlServerMessage
  | AgentSessionServerMessage
  | AgentModelServerMessage
  | LocalArtifactServerMessage;

export type AgentClientMessageEnvelope = {
  type?: string;
  requestId?: string;
};

function readJsonRecord(raw: unknown): Record<string, unknown> | null {
  try {
    const parsed = typeof raw === 'string'
      ? JSON.parse(raw) as unknown
      : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readString(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

/** `undefined` when absent, `null` when present but not 1..AGENT_TIMELINE_LIMIT_MAX. */
function readTimelineLimit(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (value === undefined) return undefined;
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= 1 && value <= AGENT_TIMELINE_LIMIT_MAX
    ? value
    : null;
}

function readOptionalString(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readOptionalStringArray(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (value === undefined) return undefined;
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value as string[]
    : null;
}

function readInputModalities(value: unknown): AgentInputModality[] | null {
  if (
    !Array.isArray(value)
    || value.length === 0
    || !value.every((item) => item === 'text' || item === 'image' || item === 'file')
  ) {
    return null;
  }
  return [...new Set(value)] as AgentInputModality[];
}

function readModelProfileSummaries(
  value: unknown,
): AgentModelProfileSummary[] | null {
  if (!Array.isArray(value)) return null;
  const profiles: AgentModelProfileSummary[] = [];
  const profileIds = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const profile = item as Record<string, unknown>;
    if (!hasOnlyKeys(profile, [
      'id',
      'label',
      'provider',
      'model',
      'endpointHost',
      'contextWindowTokens',
      'inputModalities',
      'available',
      'compatible',
      'issues',
    ])) {
      return null;
    }
    const id = typeof profile.id === 'string' ? profile.id : '';
    const label = typeof profile.label === 'string' ? profile.label : '';
    const inputModalities = readInputModalities(profile.inputModalities);
    const available = profile.available;
    const compatible = profile.compatible;
    const issues = profile.issues;
    if (
      !id
      || !label
      || !inputModalities
      || typeof available !== 'boolean'
      || typeof compatible !== 'boolean'
      || !Array.isArray(issues)
      || !issues.every((issue) => typeof issue === 'string')
    ) {
      return null;
    }
    if (profileIds.has(id)) return null;
    profileIds.add(id);
    const contextWindowTokens = profile.contextWindowTokens;
    if (
      contextWindowTokens !== undefined
      && (
        typeof contextWindowTokens !== 'number'
        || !Number.isSafeInteger(contextWindowTokens)
        || contextWindowTokens <= 0
      )
    ) {
      return null;
    }
    for (const field of ['provider', 'model', 'endpointHost'] as const) {
      if (profile[field] !== undefined && typeof profile[field] !== 'string') {
        return null;
      }
    }
    profiles.push({
      id,
      label,
      ...(typeof profile.provider === 'string'
        ? { provider: profile.provider }
        : {}),
      ...(typeof profile.model === 'string' ? { model: profile.model } : {}),
      ...(typeof profile.endpointHost === 'string'
        ? { endpointHost: profile.endpointHost }
        : {}),
      ...(typeof contextWindowTokens === 'number'
        ? { contextWindowTokens }
        : {}),
      inputModalities,
      available,
      compatible,
      issues: [...issues],
    });
  }
  return profiles;
}

function readRecord(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readLocalAttachments(
  record: Record<string, unknown>,
  key: string,
): AgentLocalAttachment[] | null | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.length > AGENT_LOCAL_ATTACHMENT_LIMIT
  ) {
    return null;
  }
  const attachments: AgentLocalAttachment[] = [];
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const candidate of value) {
    const attachment = readLocalAttachment(candidate);
    if (
      !attachment
      || ids.has(attachment.id)
      || paths.has(attachment.path)
    ) {
      return null;
    }
    ids.add(attachment.id);
    paths.add(attachment.path);
    attachments.push(attachment);
  }
  return attachments;
}

function readLocalAttachment(value: unknown): AgentLocalAttachment | null {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  if (!record || !hasOnlyKeys(record, ['id', 'source', 'kind', 'path', 'name'])) {
    return null;
  }
  const id = readString(record, 'id');
  const source = readString(record, 'source');
  const kind = readString(record, 'kind');
  const path = readString(record, 'path');
  const name = readString(record, 'name');
  if (
    !id
    || id.length > 200
    || source !== 'local-path'
    || (kind !== 'file' && kind !== 'directory')
    || !path
    || path.length > 4_096
    || path.includes('\0')
    || !isAbsoluteLocalPath(path)
    || !name
    || name.length > 255
    || name.includes('\0')
  ) {
    return null;
  }
  return { id, source, kind, path, name };
}

function isAbsoluteLocalPath(path: string) {
  return path.startsWith('/')
    || path.startsWith('\\\\')
    || /^[A-Za-z]:[\\/]/.test(path);
}

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: readonly string[]) {
  const allowed = new Set(allowedKeys);
  return Object.keys(record).every((key) => allowed.has(key));
}

function readToolAuthorizationMode(
  record: Record<string, unknown>,
  key: string,
): ToolAuthorizationMode | null {
  const value = readString(record, key);
  return isToolAuthorizationMode(value) ? value : null;
}

function readToolAuthorizationSafetyLevel(
  record: Record<string, unknown>,
  key: string,
): ToolAuthorizationSafetyLevel | null {
  const value = readString(record, key);
  return isToolAuthorizationSafetyLevel(value) ? value : null;
}

export function readAgentClientMessageEnvelope(raw: unknown): AgentClientMessageEnvelope | null {
  const record = readJsonRecord(raw);
  if (!record) {
    return null;
  }
  return {
    type: readOptionalString(record, 'type'),
    requestId: readOptionalString(record, 'requestId'),
  };
}

function readRawOperationPayload(
  record: Record<string, unknown>,
): AgentOperationRaw | null {
  const raw = readRecord(record, 'raw');
  if (!raw) return null;
  const result: AgentOperationRaw = {};
  if ('input' in raw) {
    if (!isJsonValue(raw.input)) return null;
    result.input = raw.input;
  }
  if ('output' in raw) {
    if (!isJsonValue(raw.output)) return null;
    result.output = raw.output;
  }
  if ('error' in raw) {
    if (!isJsonValue(raw.error)) return null;
    result.error = raw.error;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function readAgentEvent(record: Record<string, unknown>): AgentRuntimeEvent | null {
  const type = readString(record, 'type');
  const requestId = readString(record, 'requestId');
  if (!type || !requestId) return null;

  if (type === 'run.started') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'initiator', 'input'])) return null;
    const initiator = readString(record, 'initiator');
    const input = readRecord(record, 'input');
    if (initiator !== 'client' && initiator !== 'host') return null;
    if (input && (
      !hasOnlyKeys(input, ['role', 'text'])
      || input.role !== 'user'
      || typeof input.text !== 'string'
    )) return null;
    if (record.input !== undefined && !input) return null;
    return {
      type,
      requestId,
      initiator,
      ...(input ? { input: { role: 'user', text: input.text as string } } : {}),
    };
  }
  if (type === 'run.interrupted') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'message'])) return null;
    const message = readOptionalString(record, 'message');
    return {
      type,
      requestId,
      ...(message !== undefined ? { message } : {}),
    };
  }

  if (type === 'message.delta') {
    const role = readString(record, 'role');
    const text = readString(record, 'text');
    const messageId = readString(record, 'messageId');
    return role === 'assistant' && text != null && messageId
      ? { type, requestId, messageId, role, text }
      : null;
  }
  if (type === 'message.tool_calls') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'messageId', 'text', 'toolCalls'])) return null;
    const messageId = readString(record, 'messageId');
    const text = readString(record, 'text');
    const toolCalls = parseAgentMessageToolCalls(record.toolCalls, false);
    return messageId && text != null && toolCalls?.length
      ? { type, requestId, messageId, text, toolCalls }
      : null;
  }
  if (type === 'tool_call.settled') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'messageId', 'callId', 'status', 'error'])) return null;
    const messageId = readString(record, 'messageId');
    const callId = readString(record, 'callId');
    const status = record.status;
    const error = record.error;
    if (error !== undefined && typeof error !== 'string') return null;
    return messageId && callId && isAgentToolCallStatus(status) && status !== 'running'
      ? { type, requestId, messageId, callId, status, ...(error !== undefined ? { error } : {}) }
      : null;
  }
  if (type === 'subagent.message.completed') {
    const text = readString(record, 'text');
    const namespace = readOptionalStringArray(record, 'namespace');
    const messageId = readString(record, 'messageId');
    if (text == null || !messageId || !namespace) return null;
    return {
      type,
      requestId,
      messageId,
      namespace,
      text,
    };
  }
  if (type === 'usage.updated') {
    const usage = parseAgentTokenUsageSnapshot(record.usage);
    return usage?.scope === 'session' ? { type, requestId, usage: { ...usage, scope: 'session' } } : null;
  }
  if (type === 'message.completed') {
    const role = readString(record, 'role');
    const text = readString(record, 'text');
    const messageId = readString(record, 'messageId');
    if (role !== 'assistant' || text == null || !messageId) return null;
    let deliverables: Deliverable[] | undefined;
    try { deliverables = record.deliverables === undefined ? undefined : parseDeliverables(record.deliverables); }
    catch { return null; }
    const usage = parseAgentTokenUsageSnapshot(record.usage);
    return {
      type,
      requestId,
      messageId,
      ...(usage ? { usage } : {}),
      ...(record.resultReferences !== undefined ? { resultReferences: parseResultReferences(record.resultReferences) } : {}),
      ...(deliverables !== undefined ? { deliverables } : {}),
      role,
      text,
    };
  }
  if (type === 'operation') {
    const phase = readString(record, 'phase');
    const operation = readRecord(record, 'operation');
    const kind = operation ? readString(operation, 'kind') : null;
    if (!isOperationPhase(phase) || !operation || !kind) return null;
    const source = readRecord(operation, 'source');
    const sourceProvider = source ? readString(source, 'provider') : null;
    const sourceName = source ? readString(source, 'name') : null;
    const normalizedProvider = normalizeOperationSourceProvider(sourceProvider);
    const sourceToolName = source ? readOptionalString(source, 'toolName') : undefined;
    const sourceCallId = source ? readOptionalString(source, 'callId') : undefined;
    const raw = readRawOperationPayload(record);
    const blocks = operation.blocks === undefined
      ? undefined
      : Array.isArray(operation.blocks) && operation.blocks.every(isOperationBlock)
        ? operation.blocks
        : null;
    if (blocks === null) return null;
    return {
      type,
      requestId,
      phase,
      operation: {
        ...(readOptionalString(operation, 'id') !== undefined
          ? { id: readOptionalString(operation, 'id') }
          : {}),
        kind,
        ...(readOptionalString(operation, 'title') !== undefined
          ? { title: readOptionalString(operation, 'title') }
          : {}),
        ...(readOptionalString(operation, 'target') !== undefined
          ? { target: readOptionalString(operation, 'target') }
          : {}),
        ...(readOptionalString(operation, 'summary') !== undefined
          ? { summary: readOptionalString(operation, 'summary') }
          : {}),
        ...(blocks ? { blocks } : {}),
        ...(normalizedProvider && sourceName
          ? {
              source: {
                provider: normalizedProvider,
                name: sourceName,
                ...(sourceToolName ? { toolName: sourceToolName } : {}),
                ...(sourceCallId ? { callId: sourceCallId } : {}),
              },
            }
          : {}),
      },
      ...(raw ? { raw } : {}),
    };
  }
  if (type === 'plan.updated') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'plan'])) return null;
    const plan = record.plan === null ? null : parseAgentPlan(record.plan);
    return plan === null && record.plan !== null
      ? null
      : { type, requestId, plan };
  }
  if (type === 'interrupt.requested') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'pendingInterrupt', 'usage'])) return null;
    const pendingInterrupt = parsePendingInterruptProjection(record.pendingInterrupt);
    const usage = parseAgentTokenUsageSnapshot(record.usage);
    return pendingInterrupt ? { type, requestId, pendingInterrupt, ...(usage ? { usage } : {}) } : null;
  }
  if (type === 'system.notice' || type === 'error') {
    const message = readString(record, 'message');
    if (message == null) return null;
    if (type === 'system.notice') {
      const notice = parseAgentNotice(record);
      return { type, requestId, message, ...(notice && !isAgentErrorNotice(notice) ? notice : null) };
    }
    const diagnostics = readErrorDiagnostics(record.diagnostics);
    return {
      type,
      requestId,
      message,
      ...(diagnostics ? { diagnostics } : {}),
      ...readErrorNotice(record),
    };
  }
  return null;
}

/**
 * An error's notice. An unknown code or mismatched params leave the message
 * as its default text.
 */
function readErrorNotice(record: Record<string, unknown>): AgentErrorNotice | null {
  const notice = parseAgentNotice(record);
  return notice && isAgentErrorNotice(notice) ? notice : null;
}

function readErrorDiagnostics(value: unknown): AgentErrorDiagnostics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const chain = (value as Record<string, unknown>).chain;
  if (!Array.isArray(chain) || chain.length < 1 || chain.length > 4) return undefined;
  const result: AgentErrorDiagnostics['chain'] = [];
  for (const item of chain) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const { name, code, status } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name)) return undefined;
    if (code !== undefined && (typeof code !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(code))) return undefined;
    if (status !== undefined && (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)) return undefined;
    result.push({ name, ...(code !== undefined ? { code } : {}), ...(status !== undefined ? { status } : {}) });
  }
  return { chain: result };
}

export function parseAgentClientMessage(raw: unknown): AgentClientMessage | null {
  const record = readJsonRecord(raw);
  if (!record) return null;
  const type = readString(record, 'type');
  if (type === 'ping') return { type: 'ping' };
  if (type === 'artifact.download') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'uri'])) return null;
    const requestId = readString(record, 'requestId');
    const uri = readString(record, 'uri');
    if (!requestId || !uri || uri.length > 8192) return null;
    try { parseArtifactUri(uri); } catch { return null; }
    return { type, requestId, uri };
  }
  if (type === 'session.list' || type === 'session.new') {
    if (!hasOnlyKeys(record, ['type', 'requestId'])) return null;
    const requestId = readString(record, 'requestId');
    return requestId ? { type, requestId } : null;
  }
  if (type === 'session.snapshot.get') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'timelineLimit'])) return null;
    const requestId = readString(record, 'requestId');
    const timelineLimit = readTimelineLimit(record, 'timelineLimit');
    return requestId && timelineLimit !== null
      ? { type, requestId, ...(timelineLimit !== undefined ? { timelineLimit } : {}) }
      : null;
  }
  if (type === 'session.resume') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'sessionId', 'timelineLimit'])) return null;
    const requestId = readString(record, 'requestId');
    const sessionId = readString(record, 'sessionId');
    const timelineLimit = readTimelineLimit(record, 'timelineLimit');
    return requestId && sessionId && timelineLimit !== null
      ? { type, requestId, sessionId, ...(timelineLimit !== undefined ? { timelineLimit } : {}) }
      : null;
  }
  if (type === 'model.list') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'sessionId'])) return null;
    const requestId = readString(record, 'requestId');
    const sessionId = readString(record, 'sessionId');
    return requestId && sessionId ? { type, requestId, sessionId } : null;
  }
  if (type === 'model.select') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'sessionId',
      'modelProfileId',
    ])) return null;
    const requestId = readString(record, 'requestId');
    const sessionId = readString(record, 'sessionId');
    const modelProfileId = readString(record, 'modelProfileId');
    return requestId && sessionId && modelProfileId
      ? { type, requestId, sessionId, modelProfileId }
      : null;
  }
  if (type === 'session.compact') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'sessionId'])) return null;
    const requestId = readString(record, 'requestId');
    const sessionId = readString(record, 'sessionId');
    return requestId && sessionId ? { type, requestId, sessionId } : null;
  }
  if (type === 'chat_request') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'message',
      'attachments',
      'userId',
    ])) return null;
    const requestId = readString(record, 'requestId');
    const message = readString(record, 'message');
    const attachments = readLocalAttachments(record, 'attachments');
    if (
      !requestId
      || message == null
      || attachments === null
      || (record.userId !== undefined && !readOptionalString(record, 'userId'))
    ) return null;
    return {
      type,
      requestId,
      message,
      ...(attachments ? { attachments } : {}),
    };
  }
  if (type === 'interrupt.resume') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'interruptId', 'value'])) return null;
    const requestId = readString(record, 'requestId');
    const interruptId = readString(record, 'interruptId');
    const value = readRecord(record, 'value');
    if (!requestId || !interruptId || !value || !isJsonValue(value)) return null;
    // The value belongs to the interrupt's kind; the protocol only checks it
    // is transportable JSON.
    return { type, requestId, interruptId, value: value as ContractJsonObject };
  }
  if (type === 'run.interrupt') {
    if (!hasOnlyKeys(record, ['type', 'requestId'])) return null;
    const requestId = readString(record, 'requestId');
    return requestId ? { type, requestId } : null;
  }
  if (type === 'new_session') {
    if (!hasOnlyKeys(record, ['type', 'userId'])) return null;
    if (record.userId !== undefined && !readOptionalString(record, 'userId')) return null;
    return { type };
  }
  if (type === 'runtime_config.update') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'toolAuthorizationMode',
      'autoAuthorizationSafetyLevel',
    ])) return null;
    const requestId = readString(record, 'requestId');
    const toolAuthorizationMode = readToolAuthorizationMode(record, 'toolAuthorizationMode');
    const autoAuthorizationSafetyLevel = readToolAuthorizationSafetyLevel(record, 'autoAuthorizationSafetyLevel');
    return requestId && toolAuthorizationMode && autoAuthorizationSafetyLevel
      ? { type, requestId, toolAuthorizationMode, autoAuthorizationSafetyLevel }
      : null;
  }
  return null;
}

function parseAgentServerRecord(record: Record<string, unknown>): AgentServerMessage | null {
  const type = readString(record, 'type');
  if (type === 'pong') return { type };
  const requestId = readString(record, 'requestId');
  if (!requestId) return null;
  if (type === 'artifact.download.result') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'path'])) return null;
    const path = readString(record, 'path');
    return path && path.length <= 8192 && !/[\x00-\x1f\x7f]/u.test(path) ? { type, requestId, path } : null;
  }
  if (type === 'artifact.download.error') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'message'])) return null;
    const message = readString(record, 'message');
    return message && message.length <= 256 ? { type, requestId, message } : null;
  }
  if (type === 'session.snapshot.result') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'snapshot'])) return null;
    const snapshot = parseAgentSessionSnapshot(record.snapshot);
    return snapshot ? { type, requestId, snapshot } : null;
  }
  if (type === 'session.list.result') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'sessions'])) return null;
    if (!Array.isArray(record.sessions)) return null;
    const sessions = record.sessions.flatMap((value) => {
      const session = parseAgentSessionSummary(value);
      return session ? [session] : [];
    });
    return sessions.length === record.sessions.length
      ? { type, requestId, sessions }
      : null;
  }
  if (type === 'session.new.result' || type === 'session.resume.result') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'session', 'snapshot'])) return null;
    const session = parseAgentSessionSummary(record.session);
    const snapshot = parseAgentSessionSnapshot(record.snapshot);
    if (
      !session
      || !snapshot
      || snapshot.session.sessionId !== session.id
      || snapshot.session.kind !== session.kind
    ) {
      return null;
    }
    return { type, requestId, session, snapshot };
  }
  if (type === 'session.compact.result') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'compacted', 'snapshot'])) return null;
    const snapshot = parseAgentSessionSnapshot(record.snapshot);
    return typeof record.compacted === 'boolean' && snapshot
      ? { type, requestId, compacted: record.compacted, snapshot }
      : null;
  }
  if (type === 'session.error') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'operation', 'message', 'code', 'params'])) return null;
    const operation = readString(record, 'operation');
    const message = readString(record, 'message');
    if (
      (
        operation !== 'snapshot'
        && operation !== 'list'
        && operation !== 'new'
        && operation !== 'resume'
        && operation !== 'compact'
      )
      || message === null
    ) {
      return null;
    }
    return { type, requestId, operation, message, ...readErrorNotice(record) };
  }
  if (type === 'model.list.result') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'sessionId',
      'defaultProfileId',
      'selectedProfileId',
      'requiredInputModalities',
      'profiles',
    ])) return null;
    const sessionId = readString(record, 'sessionId');
    const defaultProfileId = readString(record, 'defaultProfileId');
    const selectedProfileId = readString(record, 'selectedProfileId');
    const requiredInputModalities = readInputModalities(
      record.requiredInputModalities,
    );
    const profiles = readModelProfileSummaries(record.profiles);
    return sessionId
      && defaultProfileId
      && selectedProfileId
      && requiredInputModalities
      && profiles
      && profiles.some((profile) => profile.id === defaultProfileId)
      && profiles.some((profile) => profile.id === selectedProfileId)
      ? {
          type,
          requestId,
          sessionId,
          defaultProfileId,
          selectedProfileId,
          requiredInputModalities,
          profiles,
        }
      : null;
  }
  if (type === 'model.select.result') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'sessionId',
      'selectedProfileId',
      'snapshot',
    ])) return null;
    const sessionId = readString(record, 'sessionId');
    const selectedProfileId = readString(record, 'selectedProfileId');
    const snapshot = parseAgentSessionSnapshot(record.snapshot);
    return sessionId
      && selectedProfileId
      && snapshot?.session.sessionId === sessionId
      && snapshot.session.runtime?.modelProfileId === selectedProfileId
      ? { type, requestId, sessionId, selectedProfileId, snapshot }
      : null;
  }
  if (type === 'model.select.error') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'sessionId',
      'modelProfileId',
      'code',
      'message',
    ])) return null;
    const sessionId = readString(record, 'sessionId');
    const modelProfileId = readOptionalString(record, 'modelProfileId');
    const code = readString(record, 'code');
    const message = readString(record, 'message');
    if (
      !sessionId
      || message === null
      || (
        code !== 'session_not_found'
        && code !== 'session_not_active'
        && code !== 'run_active'
        && code !== 'review_pending'
        && code !== 'profile_unavailable'
        && code !== 'profile_incompatible'
        && code !== 'selection_failed'
      )
    ) {
      return null;
    }
    return {
      type,
      requestId,
      sessionId,
      ...(modelProfileId ? { modelProfileId } : {}),
      code,
      message,
    };
  }
  if (type === 'runtime_config.result') {
    if (!hasOnlyKeys(record, [
      'type',
      'requestId',
      'toolAuthorizationMode',
      'autoAuthorizationSafetyLevel',
    ])) return null;
    const toolAuthorizationMode = readToolAuthorizationMode(
      record,
      'toolAuthorizationMode',
    );
    const autoAuthorizationSafetyLevel = readToolAuthorizationSafetyLevel(record, 'autoAuthorizationSafetyLevel');
    return toolAuthorizationMode && autoAuthorizationSafetyLevel
      ? { type, requestId, toolAuthorizationMode, autoAuthorizationSafetyLevel }
      : null;
  }
  if (type === 'runtime_config.error') {
    if (!hasOnlyKeys(record, ['type', 'requestId', 'message', 'code', 'params'])) return null;
    const message = readString(record, 'message');
    return message !== null ? { type, requestId, message, ...readErrorNotice(record) } : null;
  }
  if (type === 'event') {
    const eventRecord = readRecord(record, 'event');
    const event = eventRecord ? readAgentEvent(eventRecord) : null;
    return event && event.requestId === requestId ? { type, requestId, event } : null;
  }
  if (type === 'interrupting') {
    const message = readOptionalString(record, 'message');
    return {
      type,
      requestId,
      ...(message !== undefined ? { message } : {}),
    } as AgentServerMessage;
  }
  return null;
}

export function parseAgentServerMessage(raw: unknown): AgentServerMessage | null {
  const record = readJsonRecord(raw);
  if (!record) return null;
  return parseAgentServerRecord(record);
}

export function buildAgentEventEnvelope(
  event: AgentRuntimeEvent,
): AgentRuntimeEventEnvelope {
  return {
    type: 'event',
    requestId: event.requestId,
    event,
  };
}

function isOperationPhase(value: string | null): value is AgentOperationPhase {
  return value === 'started'
    || value === 'updated'
    || value === 'completed'
    || value === 'failed'
    || value === 'interrupted';
}

function normalizeOperationSourceProvider(value: string | null): 'toolkit' | 'runtime' | null {
  if (value === 'toolkit' || value === 'runtime') return value;
  return null;
}
