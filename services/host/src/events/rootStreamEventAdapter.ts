import { isPublicRunMessage, readMessageToolCalls, readToolResults } from '../agent/agentStreamEvents';
import type { StreamToolsPayload } from '../agent/agentStreamEvents';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { isGraphInterrupt } from '@langchain/langgraph';
import type { AgentMessageToolCall } from '@pinpawo/agent-session';
import { isSyntheticAgentMessage, readMessageText } from '@pinpawo/pet-agent';

export const rootStreamModes = ['values', 'tools', 'custom', 'messages'] as const;
export type RootGraphChunk =
  | [namespace: string[], mode: 'values', data: unknown]
  | [namespace: string[], mode: 'tools', data: StreamToolsPayload]
  | [namespace: string[], mode: 'custom' | 'messages', data: unknown];

export type RootStreamChatEvent =
  | { type: 'assistant.delta'; messageId: string; text: string }
  | { type: 'subagent.message'; namespace: string[]; messageId: string; text: string }
  | { type: 'tool'; data: StreamToolsPayload }
  | { type: 'runtime.custom'; streamSequence: number; name: string; data: unknown }
  | { type: 'tool_calls.message'; messageId: string; text: string; toolCalls: Array<Omit<AgentMessageToolCall, 'status'>> }
  | { type: 'tool_call.settled'; messageId: string; callId: string; status: 'completed' | 'failed'; error?: string }
  | { type: 'values'; values: Record<string, unknown> }
  | { type: 'interrupt'; interrupts: unknown[] };

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Root values own public conversation; Capability values own completed child messages. */
export async function* adaptRootStream(chunks: AsyncIterable<RootGraphChunk>): AsyncGenerator<RootStreamChatEvent> {
  const seenMessages = new Set<string>();
  const childMessages = new Map<string, Set<string>>();
  const openToolCalls = new Map<string, string>();
  let receivedInitialValues = false;
  let sequence = 0;
  for await (const [namespace, mode, data] of chunks) {
    sequence++;
    const inCapability = namespace[0]?.startsWith('capability:') === true;
    if (mode === 'tools') {
      // The outer delegation is a committed main-conversation tool call, not a
      // second operation. An interrupt from a child is a pause, not failure.
      if (inCapability && namespace.length > 1
        && !(data.event === 'on_tool_error' && data.error != null && isGraphInterrupt(data.error))) {
        yield { type: 'tool', data };
      }
      continue;
    }

    // Keep model streaming enabled, but publish completed messages from state.
    if (mode === 'messages') continue;
    const values = readRecord(data);
    if (!values) continue;
    if (mode === 'custom') {
      if (typeof values.name === 'string') {
        yield { type: 'runtime.custom', streamSequence: sequence, name: values.name, data: values.data };
      }
      continue;
    }

    if (Array.isArray(values.__interrupt__)) {
      if (namespace.length === 0 && values.__interrupt__.length) {
        yield { type: 'interrupt', interrupts: values.__interrupt__ };
      }
      continue;
    }
    const messages: unknown[] = Array.isArray(values.messages) ? values.messages : [];
    if (namespace.length) {
      if (!inCapability || namespace.length !== 1) continue;
      const key = namespace.join('|');
      const seen = childMessages.get(key);
      const current = seen ?? new Set<string>();
      childMessages.set(key, current);
      for (const message of messages) {
        const id = readRecord(message)?.id;
        if (typeof id !== 'string' || current.has(id)) continue;
        current.add(id);
        if (!seen || !AIMessage.isInstance(message) || isSyntheticAgentMessage(message)) continue;
        const text = readMessageText(message);
        if (text) yield { type: 'subagent.message', namespace, messageId: id, text };
      }
      continue;
    }

    const last = messages.at(-1);
    if (receivedInitialValues && AIMessage.isInstance(last) && last.id && !seenMessages.has(last.id)
      && !last.tool_calls?.length && isPublicRunMessage(last, values.runId)) {
      const text = readMessageText(last);
      if (text) yield { type: 'assistant.delta', messageId: last.id, text };
    }
    yield* projectMainToolCalls(values, messages, seenMessages, openToolCalls, receivedInitialValues);
    for (const message of messages) {
      const id = readRecord(message)?.id;
      if (typeof id === 'string') seenMessages.add(id);
    }
    receivedInitialValues = true;
    yield { type: 'values', values };
  }
}

function* projectMainToolCalls(
  values: Record<string, unknown>,
  messages: readonly unknown[],
  seenMessages: ReadonlySet<string>,
  openToolCalls: Map<string, string>,
  announce: boolean,
): Generator<RootStreamChatEvent> {
  const results = readToolResults(messages);
  function* settle(): Generator<RootStreamChatEvent> {
    for (const [callId, messageId] of openToolCalls) {
      const result = results.get(callId);
      if (!result) continue;
      openToolCalls.delete(callId);
      yield { type: 'tool_call.settled', messageId, callId, ...result };
    }
  }
  // Earlier calls end before the message after them begins.
  yield* settle();
  for (const message of messages as BaseMessage[]) {
    const toolCalls = readMessageToolCalls(message);
    if (!message.id || !toolCalls.length || !isPublicRunMessage(message, values.runId)) continue;
    if (announce && !seenMessages.has(message.id)) {
      yield { type: 'tool_calls.message', messageId: message.id, text: readMessageText(message), toolCalls };
      for (const call of toolCalls) openToolCalls.set(call.id, message.id);
    } else if (!announce) {
      for (const call of toolCalls) if (!results.has(call.id)) openToolCalls.set(call.id, message.id);
    }
  }
  yield* settle();
}
