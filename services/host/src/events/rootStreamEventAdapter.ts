import { isPublicRunMessage, readMessageToolCalls, readToolResults } from '../agent/agentStreamEvents';
import type { StreamToolsPayload } from '../agent/agentStreamEvents';
import { AIMessage, AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { isGraphInterrupt } from '@langchain/langgraph';
import type { AgentMessageToolCall } from '@pinpawo/agent-session';
import { isSyntheticAgentMessage, readMessageText } from '@pinpawo/pet-agent';

export const rootStreamModes = ['updates', 'values', 'tools', 'custom', 'messages'] as const;
export type RootGraphChunk =
  | [namespace: string[], mode: 'tools', data: StreamToolsPayload]
  | [namespace: string[], mode: 'updates' | 'values' | 'custom' | 'messages', data: unknown];

export type RootStreamChatEvent =
  | { type: 'assistant.delta'; messageId: string; text: string }
  | { type: 'subagent.message'; namespace: string[]; messageId: string; text: string }
  | { type: 'tool'; data: StreamToolsPayload }
  | { type: 'runtime.custom'; streamSequence: number; name: string; data: unknown }
  | { type: 'tool_calls.message'; messageId: string; text: string; toolCalls: Array<Omit<AgentMessageToolCall, 'status'>> }
  | { type: 'tool_call.settled'; messageId: string; callId: string; status: 'completed' | 'failed'; error?: string }
  | { type: 'values'; values: Record<string, unknown>; planChanged: boolean }
  | { type: 'interrupt'; interrupts: unknown[] };

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readNodeMessages(value: unknown): BaseMessage[] {
  const messages = readRecord(value)?.messages;
  return Array.isArray(messages) ? messages : [];
}

/** Live messages come from their writer, never from a full-history scan. */
export async function* adaptRootStream(chunks: AsyncIterable<RootGraphChunk>): AsyncGenerator<RootStreamChatEvent> {
  const openToolCalls = new Map<string, string>();
  const streamedEntry = new Set<string>();
  let initialized = false;
  let planChanged = false;
  let runId: unknown;
  let sequence = 0;
  for await (const [namespace, mode, data] of chunks) {
    sequence++;
    const inCapability = namespace[0]?.startsWith('capability:') === true;
    if (mode === 'tools') {
      if (inCapability && namespace.length > 1
        && !(data.event === 'on_tool_error' && data.error != null && isGraphInterrupt(data.error))) {
        yield { type: 'tool', data };
      }
      continue;
    }
    if (mode === 'messages') {
      // Only Entry's public-facing model streams text. Other model tokens stay private.
      if (namespace.length !== 2 || !namespace[0]?.startsWith('entryAnswer:') || !Array.isArray(data)) continue;
      const [chunk, metadata] = data;
      if (metadata?.langgraph_node !== 'model' || !AIMessageChunk.isInstance(chunk) || !chunk.id) continue;
      const text = chunk.text;
      if (!text) continue;
      streamedEntry.add(chunk.id);
      yield { type: 'assistant.delta', messageId: chunk.id, text };
      continue;
    }
    const payload = readRecord(data);
    if (!payload) continue;
    if (mode === 'custom') {
      if (typeof payload.name === 'string') {
        yield { type: 'runtime.custom', streamSequence: sequence, name: payload.name, data: payload.data };
      }
      continue;
    }
    if (mode === 'values') {
      if (namespace.length || Array.isArray(payload.__interrupt__)) continue;
      runId = payload.runId;
      if (!initialized) {
        // On resume, the existing delegation is already visible and only needs settlement.
        const last = readNodeMessages(payload).at(-1);
        if (last?.id && isPublicRunMessage(last, runId)) {
          for (const call of readMessageToolCalls(last)) openToolCalls.set(call.id, last.id);
        }
      }
      initialized = true;
      yield { type: 'values', values: payload, planChanged };
      planChanged = false;
      continue;
    }

    if (Array.isArray(payload.__interrupt__)) {
      if (!namespace.length && payload.__interrupt__.length) yield { type: 'interrupt', interrupts: payload.__interrupt__ };
      continue;
    }
    if (readRecord(payload.__metadata__)?.cached === true) continue;
    if (namespace.length) {
      if (!inCapability || namespace.length !== 1) continue;
      // Middleware may return the whole history as its write; the model node only writes its new output.
      for (const message of readNodeMessages(payload.model_request)) {
        if (!AIMessage.isInstance(message) || !message.id || isSyntheticAgentMessage(message)) continue;
        const text = readMessageText(message);
        if (text) yield { type: 'subagent.message', namespace, messageId: message.id, text };
      }
      continue;
    }

    for (const [node, state] of Object.entries(payload)) {
      if (node !== 'entryAnswer' && node !== 'runSupervisor' && node !== 'capability') continue;
      planChanged = true;
      // A normally completed Entry subgraph may return its full state. Only its
      // current-run suffix is relevant; a Command handoff is already incremental.
      let messages = readNodeMessages(state);
      if (node === 'entryAnswer') {
        let index = messages.length;
        while (index > 0 && isPublicRunMessage(messages[index - 1], runId)) index--;
        messages = messages.slice(index);
      }
      for (const message of messages) {
        for (const [callId, result] of readToolResults([message])) {
          const messageId = openToolCalls.get(callId);
          if (!messageId) continue;
          openToolCalls.delete(callId);
          yield { type: 'tool_call.settled', messageId, callId, ...result };
        }
        if (!AIMessage.isInstance(message) || !message.id || !isPublicRunMessage(message, runId)) continue;
        const toolCalls = readMessageToolCalls(message);
        const text = readMessageText(message);
        if (toolCalls.length) {
          yield { type: 'tool_calls.message', messageId: message.id, text, toolCalls };
          for (const call of toolCalls) openToolCalls.set(call.id, message.id);
        } else if (text && !streamedEntry.has(message.id)) {
          yield { type: 'assistant.delta', messageId: message.id, text };
        }
      }
    }
  }
}
