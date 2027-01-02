import { OpenSessionCalls, readSessionMessage } from '../conversation/sessionMessages';
import type { StreamToolsPayload } from '../agent/agentStreamEvents';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { isGraphInterrupt } from '@langchain/langgraph';
import { agentSystemNoticeEvent, type AgentRuntimeEvent, type AgentOperationEvent, type AgentPlan, type AgentSystemNotice } from '@pinpawo/agent-session';
import { projectCurrentPlan } from '../conversation/currentPlanProjection';
import {
  GLOBAL_REVIEW_POLICY_RUNTIME_EVENT,
  SUBAGENT_OPERATIONS_EVENT,
  getAgentMessageRunId,
  isSyntheticAgentMessage,
  readMessageText,
  type SubagentToolOperationMetadata,
} from '@pinpawo/pet-agent';

// Keep native model streaming enabled, but publish only committed message updates.
export const rootStreamModes = ['updates', 'values', 'tools', 'custom', 'messages'] as const;
export type RootGraphChunk =
  | [namespace: string[], mode: 'tools', data: StreamToolsPayload]
  | [namespace: string[], mode: 'updates' | 'values' | 'custom' | 'messages', data: unknown];

type RootStreamObserver = {
  requestId: string;
  onGraphStarted?: () => void;
  isCurrent: () => boolean;
  emitEvent: (event: AgentRuntimeEvent) => void;
  projectToolEvent?: (payload: StreamToolsPayload) => AgentOperationEvent | void;
  acceptDelegationOperations?: (operations: Record<string, SubagentToolOperationMetadata>) => void;
  onPlan: (plan: AgentPlan | null) => void;
};

export type RootStreamResult = {
  messages: BaseMessage[];
  interrupts: unknown[] | null;
  visibleReply: { messageId: string; text: string } | null;
};

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readNodeMessages(value: unknown): BaseMessage[] {
  const messages = readRecord(value)?.messages;
  return Array.isArray(messages) ? messages : [];
}

function belongsToRun(message: BaseMessage, runId: unknown) {
  return typeof runId === 'string' && getAgentMessageRunId(message) === runId;
}

function isWorkerNamespace([node, task]: readonly string[]) {
  return node?.startsWith('capability:') && /^worker-[0-9a-f]{24}:.+$/.test(task ?? '');
}

function readDisplayText(value: unknown, maxLength = 500): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxLength) : null;
}

function readAuthorizedToolLabels(data: Record<string, unknown> | null) {
  const toolCalls = Array.isArray(data?.toolCalls) ? data.toolCalls : [];
  const toolLabels = toolCalls.flatMap((toolCall) => {
    const entry = readRecord(toolCall);
    const toolName = readDisplayText(entry?.toolName, 80);
    if (!toolName) return [];
    const toolkitName = readDisplayText(entry?.toolkitName, 80);
    return [toolkitName ? `${toolkitName} · ${toolName}` : toolName];
  });
  if (toolLabels.length > 0) return [...new Set(toolLabels)].slice(0, 6);
  const toolName = readDisplayText(data?.toolName, 80);
  return toolName ? [toolName] : [];
}

function projectGlobalPolicyAuthorization(
  name: string,
  rawData: unknown,
  requestId: string,
  streamSequence: number,
): Extract<AgentRuntimeEvent, { type: 'operation' }> | null {
  const isAuto = name === GLOBAL_REVIEW_POLICY_RUNTIME_EVENT.AUTO_AUTHORIZED;
  const isCustomPolicy = name === GLOBAL_REVIEW_POLICY_RUNTIME_EVENT.CUSTOM_AUTHORIZED;
  if (!isAuto && !isCustomPolicy) return null;

  const data = readRecord(rawData);
  const toolLabels = readAuthorizedToolLabels(data);
  const reason = readDisplayText(data?.reason);
  const reportedBatchSize = typeof data?.batchSize === 'number'
    && Number.isInteger(data.batchSize)
    && data.batchSize > 0
    ? data.batchSize
    : null;
  const batchSize = reportedBatchSize ?? Math.max(1, toolLabels.length);
  const label = isAuto ? '自动授权' : '按策略授权';

  return {
    type: 'operation',
    requestId,
    phase: 'completed',
    operation: {
      id: `authorization:${name}:${streamSequence}`,
      kind: 'runtime.authorization',
      title: batchSize > 1 ? `${label} · ${batchSize} 项操作` : label,
      ...(toolLabels.length > 0 ? { summary: toolLabels.join(' · ') } : {}),
      ...(reason ? { blocks: [{ kind: 'text' as const, label: '原因', text: reason }] } : {}),
      source: {
        provider: 'runtime',
        name: 'global_review_policy',
      },
    },
  };
}

/** Keep human-recorded session authorization as a compact notice. */
function toolAuthorizationNotice(name: string, rawData: unknown): AgentSystemNotice | null {
  if (name !== 'tool_authorization_recorded') {
    return null;
  }
  const data = readRecord(rawData);
  if (data?.source === 'auto_review') {
    return null;
  }
  const toolName = typeof data?.toolName === 'string' && data.toolName.trim()
    ? data.toolName
    : null;
  return { code: 'tool_authorized_for_session', params: toolName ? { toolName } : {} };
}

function readDelegationOperations(data: unknown): Record<string, SubagentToolOperationMetadata> | null {
  return readRecord(readRecord(data)?.operations) as Record<string, SubagentToolOperationMetadata> | null;
}

/** Live messages come from their writer, never from a full-history scan. */
export async function consumeRootStream(
  chunks: AsyncIterable<RootGraphChunk>,
  observer: RootStreamObserver,
  result: RootStreamResult,
): Promise<void> {
  const { requestId, emitEvent } = observer;
  const openToolCalls = new OpenSessionCalls<string>();
  let initialized = false;
  let planChanged = false;
  let runId: unknown;
  let sequence = 0;
  for await (const [namespace, mode, data] of chunks) {
    sequence++;
    // While draining a cancelled stream, still recognize its first Root state.
    const current = observer.isCurrent();
    if (!current && (namespace.length || mode !== 'values')) continue;
    if (mode === 'tools') {
      if (isWorkerNamespace(namespace) && namespace[2]?.startsWith('tools:')
        && !(data.event === 'on_tool_error' && data.error != null && isGraphInterrupt(data.error))) {
        const operation = observer.projectToolEvent?.(data);
        if (operation) emitEvent(operation);
      }
      continue;
    }
    if (mode === 'messages') continue;
    const payload = readRecord(data);
    if (!payload) continue;
    if (mode === 'custom') {
      if (typeof payload.name !== 'string') continue;
      if (payload.name === SUBAGENT_OPERATIONS_EVENT) {
        const operations = readDelegationOperations(payload.data);
        if (operations) observer.acceptDelegationOperations?.(operations);
      } else {
        const authorization = projectGlobalPolicyAuthorization(payload.name, payload.data, requestId, sequence);
        if (authorization) emitEvent(authorization);
        else {
          const notice = toolAuthorizationNotice(payload.name, payload.data);
          if (notice) emitEvent(agentSystemNoticeEvent(requestId, notice));
        }
      }
      continue;
    }
    if (mode === 'values') {
      if (namespace.length || Array.isArray(payload.__interrupt__)) continue;
      if (!runId && typeof payload.runId === 'string' && payload.runId) observer.onGraphStarted?.();
      runId = payload.runId;
      if (!current) continue;
      if (!initialized) {
        // On resume, the existing delegation is already visible and only needs settlement.
        const last = readNodeMessages(payload).at(-1);
        if (last?.id && belongsToRun(last, runId)) {
          const source = readSessionMessage(last);
          if (source?.role === 'assistant') {
            for (const call of source.toolCalls) openToolCalls.open(last, call.id, last.id);
          }
        }
      }
      initialized = true;
      if (Array.isArray(payload.messages)) result.messages = payload.messages;
      if (planChanged) observer.onPlan(projectCurrentPlan(payload));
      planChanged = false;
      continue;
    }

    if (Array.isArray(payload.__interrupt__)) {
      if (!namespace.length && payload.__interrupt__.length) (result.interrupts ??= []).push(...payload.__interrupt__);
      continue;
    }
    if (readRecord(payload.__metadata__)?.cached === true) continue;
    if (namespace.length) {
      if (namespace.length !== 2 || !isWorkerNamespace(namespace)) continue;
      // Middleware may return the whole history as its write; the model node only writes its new output.
      for (const message of readNodeMessages(payload.model_request)) {
        if (!AIMessage.isInstance(message) || !message.id || isSyntheticAgentMessage(message)) continue;
        const text = readMessageText(message);
        if (text) emitEvent({ type: 'subagent.message.completed', requestId, namespace, messageId: message.id, text });
      }
      continue;
    }

    for (const [node, state] of Object.entries(payload)) {
      if (node !== 'entryAnswer' && node !== 'runSupervisor' && node !== 'capability') continue;
      planChanged = true;
      // Entry may return full state or just a handoff. Bound the write by run
      // before checking visibility: a hidden goal can follow the routing pair.
      // Do not publish Entry model tokens: text can precede a routing call.
      let messages = readNodeMessages(state);
      if (node === 'entryAnswer') {
        let index = messages.length;
        while (index > 0 && belongsToRun(messages[index - 1], runId)) index--;
        messages = messages.slice(index);
      }
      for (const message of messages) {
        const source = readSessionMessage(message);
        if (source?.role === 'tool') {
          const { callId, settlement } = source;
          const messageId = openToolCalls.take(message, callId);
          if (!messageId) continue;
          emitEvent({ type: 'tool_call.settled', requestId, messageId, callId, ...settlement });
          continue;
        }
        if (source?.role !== 'assistant' || !message.id || !belongsToRun(message, runId)) continue;
        const { toolCalls, text } = source;
        if (toolCalls.length) {
          emitEvent({ type: 'message.tool_calls', requestId, messageId: message.id, text, toolCalls });
          for (const call of toolCalls) openToolCalls.open(message, call.id, message.id);
        } else if (text) {
          // Keep the live Session message identity for terminal settlement.
          result.visibleReply = { messageId: message.id, text: (result.visibleReply?.text ?? '') + text };
          emitEvent({ type: 'message.delta', requestId, messageId: message.id, role: 'assistant', text });
        }
      }
    }
  }
}
