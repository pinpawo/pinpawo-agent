import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  AIMessage, AIMessageChunk, collapseToolCallChunks, type ToolCall, type ToolCallChunk,
} from '@langchain/core/messages';
import { isToolCallContentBlock } from '../../utils/messages';

export class ToolCallProtocolError extends Error {
  override name = 'ToolCallProtocolError';
}

class RecoverableCallError extends ToolCallProtocolError {}

function usable(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0;
}

function sameCall(a: ToolCall, b: ToolCall) {
  return a.name === b.name && isDeepStrictEqual(a.args, b.args);
}

// Check the whole batch before considering recovery. A conflict takes priority
// over an earlier missing ID or repeated call.
function validate(message: AIMessage) {
  if (!message.tool_calls?.length && !message.invalid_tool_calls?.length) return;
  const seen = new Map<string, ToolCall>();
  let repair = false;
  for (const call of message.tool_calls ?? []) {
    if (!usable(call.id)) {
      repair = true;
      continue;
    }
    const previous = seen.get(call.id);
    if (previous && !sameCall(previous, call)) {
      throw new ToolCallProtocolError('One tool call ID refers to different tools or arguments.');
    }
    if (previous) repair = true;
    seen.set(call.id, call);
  }
  const invalid = new Set<string>();
  for (const call of message.invalid_tool_calls ?? []) {
    if (!usable(call.id)) repair = true;
    else {
      if (seen.has(call.id) || invalid.has(call.id)) {
        throw new ToolCallProtocolError('An invalid tool call has a conflicting ID.');
      }
      invalid.add(call.id);
    }
  }
  if (repair) throw new RecoverableCallError('Missing or repeated tool call ID.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only inspect original arguments on the exceptional path. The SDK's partial
// JSON parser may close a truncated object, which cannot justify an execution.
function readCall(value: unknown): ToolCall {
  if (!isRecord(value)) throw new ToolCallProtocolError('Malformed tool call representation.');
  if (value.type === 'function_call' && value.status != null && value.status !== 'completed') {
    throw new ToolCallProtocolError('Incomplete function call in Responses output.');
  }
  const fn = isRecord(value.function) ? value.function : value;
  const id = value.type === 'function_call' ? value.call_id : value.id;
  const name = fn.name;
  let args = fn.arguments ?? fn.input ?? fn.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      throw new ToolCallProtocolError('Incomplete JSON in a tool call.');
    }
  }
  if (!usable(name) || !isRecord(args)) throw new ToolCallProtocolError('Incomplete tool call.');
  return { type: 'tool_call', name, args, id: usable(id) ? id : undefined };
}

function matches(a: ToolCall, b: ToolCall) {
  return (a.id === b.id || (!usable(a.id) && !usable(b.id))) && sameCall(a, b);
}

/**
 * A repair, history collision or Entry route selection must change the same
 * call in every representation used by the next request. Never join by position.
 * Keys are the original calls. An omitted target removes that call.
 */
export function rewriteToolCalls(
  message: AIMessage,
  edits: ReadonlyMap<ToolCall, ToolCall | undefined>,
  invalid = message.invalid_tool_calls ?? [],
): AIMessage {
  const originals = [...edits.keys()];
  const calls = [...edits.values()].filter((c): c is ToolCall => !!c);
  function rewrite<T>(items: T[], isCall: (item: T) => boolean, field = 'id') {
    const kept = new Set<string>();
    const result: T[] = [];
    for (const item of items) {
      if (!isCall(item)) {
        result.push(item);
        continue;
      }
      if (!isRecord(item)) throw new ToolCallProtocolError('Malformed tool call representation.');
      if (invalid.some(call => call.id === item[field])) {
        result.push(item);
        continue;
      }
      const copy = readCall(item);
      const original = originals.find(call => matches(call, copy));
      if (!original) throw new ToolCallProtocolError('Tool call representations disagree.');
      const id = edits.get(original)?.id;
      if (!id || kept.has(id)) continue;
      kept.add(id);
      result.push(item[field] === id ? item : { ...item, [field]: id });
    }
    if (kept.size !== calls.length) throw new ToolCallProtocolError('Incomplete tool call representation.');
    return result;
  }
  // The v1 constructor can append blocks to the supplied array.
  const content = Array.isArray(message.content)
    ? (message.content.some(isToolCallContentBlock)
      ? rewrite(message.content, isToolCallContentBlock) : [...message.content])
    : message.content;
  const extra = { ...message.additional_kwargs };
  if (extra.tool_calls?.length) extra.tool_calls = rewrite(extra.tool_calls, () => true);
  const metadata = { ...message.response_metadata };
  // Responses v0 replays output ahead of tool_calls. The item id (fc_*)
  // belongs to the output item and must never be replaced with its call_id.
  const isOutput = (item: unknown): item is Record<string, unknown> => isRecord(item) && item.type === 'function_call';
  const itemIds = extra.__openai_function_call_ids__;
  if (Array.isArray(metadata.output) && metadata.output.length) {
    const output = rewrite(metadata.output, isOutput, 'call_id');
    metadata.output = output;
    if (itemIds) {
      extra.__openai_function_call_ids__ = Object.fromEntries(
        output.filter(isOutput).map(item => [item.call_id, item.id]),
      );
    }
  } else if (isRecord(itemIds)) {
    // Without output, the SDK looks up the item by the (possibly new) call ID.
    const kept = new Set<string>();
    const pairs: [string, string][] = [];
    for (const [original, target] of edits) {
      if (!target?.id) continue;
      const itemId = itemIds[String(original.id)];
      if (typeof itemId !== 'string' || kept.has(itemId)) {
        throw new ToolCallProtocolError('Cannot associate the Responses item with a unique call.');
      }
      kept.add(itemId);
      pairs.push([target.id, itemId]);
    }
    extra.__openai_function_call_ids__ = Object.fromEntries(pairs);
  }
  const expectedCount = calls.length;
  const result = new AIMessage({
    id: message.id, name: message.name, content, tool_calls: calls, invalid_tool_calls: invalid,
    additional_kwargs: extra, response_metadata: metadata, usage_metadata: message.usage_metadata,
  });
  if (result.tool_calls?.length !== expectedCount) {
    throw new ToolCallProtocolError('Rebuilding the message changed the number of tool calls.');
  }
  return result;
}

function recover(message: AIMessage) {
  const meta = message.response_metadata;
  const reasons = [meta.finish_reason, meta.normalized_finish_reason, meta.stop_reason,
    message.additional_kwargs.stop_reason, meta.status];
  const unsafe = ['length', 'max_tokens', 'incomplete', 'refusal', 'safety', 'content_filter',
    'error', 'failed', 'cancelled', 'in_progress', 'queued'];
  if (reasons.some(reason => unsafe.includes(String(reason)))) {
    throw new ToolCallProtocolError('Cannot repair an unfinished model response.');
  }
  const chunks = AIMessageChunk.isInstance(message) ? message.tool_call_chunks : undefined;
  const invalid = message.invalid_tool_calls ?? [];
  const calls = message.tool_calls ?? [];
  if (invalid.length) {
    // Core 1.5 also classifies well-formed legacy chunks without IDs as
    // invalid. Never infer an executable call from an error or raw block alone.
    if (!chunks?.length || meta.output_version === 'v1' || invalid.some(c => usable(c.id))
      || !reasons.some(reason => ['tool_calls', 'tool_use', 'completed'].includes(String(reason)))) {
      throw new ToolCallProtocolError('Cannot establish a complete tool call from this response.');
    }
  }
  const edits = new Map<ToolCall, ToolCall>();
  const seen = new Set<string>();
  const missing: ToolCall[] = [];
  function add(call: ToolCall, chunk?: ToolCallChunk) {
    if (!usable(call.name) || !isRecord(call.args)) throw new ToolCallProtocolError('Incomplete tool call.');
    if (usable(call.id)) {
      // Validation has already ruled out a conflicting payload.
      if (seen.has(call.id)) return;
      seen.add(call.id);
      edits.set(call, call);
      return;
    }
    if (missing.some(other => sameCall(other, call))) {
      throw new ToolCallProtocolError('Cannot distinguish identical calls without IDs.');
    }
    missing.push(call);
    const target = { ...call, id: `call_${randomUUID()}` };
    if (chunk) {
      const parsed = collapseToolCallChunks([{ ...chunk, id: target.id }]);
      if (parsed.tool_calls.length !== 1 || !matches(parsed.tool_calls[0], target)) {
        throw new ToolCallProtocolError('Tool call could not be validated after ID recovery.');
      }
    }
    edits.set(call, target);
  }

  if (chunks?.length) {
    // Match the completed chunks against both SDK lists before recovering
    // anything. Their order can differ, including when invalid calls are split out.
    const remaining = [...calls, ...invalid.map(readCall)];
    const indexes = new Set<number>();
    for (const chunk of chunks) {
      const call = readCall(chunk);
      const index = remaining.findIndex(candidate => matches(candidate, call));
      if (index < 0 || chunk.index === undefined || !Number.isInteger(chunk.index) || indexes.has(chunk.index)) {
        throw new ToolCallProtocolError('Cannot match the completed tool call chunks.');
      }
      indexes.add(chunk.index);
      remaining.splice(index, 1);
      add(call, chunk);
    }
    if (remaining.length) throw new ToolCallProtocolError('Missing tool call chunks.');
  } else {
    for (const call of calls) add(call);
  }
  return rewriteToolCalls(message, edits, []);
}

/** A single completed response, before routing, review or tool execution. */
export function checkModelToolCalls(message: AIMessage): AIMessage {
  try {
    validate(message);
    return message;
  } catch (error) {
    if (!(error instanceof RecoverableCallError)) throw error;
  }
  const repaired = recover(message);
  validate(repaired);
  return repaired;
}
