import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { DeltaValue, Overwrite, ReducedValue, StateSchema, UntrackedValue, type AnyStateSchema, type StateSchemaFields } from '@langchain/langgraph';
import { getInteropZodObjectShape, isInteropZodObject } from '@langchain/core/utils/types';
import type { AnyAgentMiddleware } from 'langchain';
import { z } from 'zod';
import { readMessageToolCallIds } from '../utils/messages';
import { getAgentMessageMetadata } from '../agent/messages';

/** Keep complete native exchanges in child history order, including linked attachments. */
function privateToolExchanges(messages: readonly BaseMessage[], excludedIds: ReadonlySet<string>) {
  const retained: BaseMessage[] = [];
  const usedCalls = new Set(messages.filter(message => message.id && excludedIds.has(message.id))
    .flatMap(readMessageToolCallIds));
  for (let index = 0; index < messages.length;) {
    const call = messages[index++]!;
    if (!AIMessage.isInstance(call) || !call.tool_calls?.length) continue;
    const expected = new Set(readMessageToolCallIds(call));
    const seen = new Set<string>();
    const group = [call] as BaseMessage[];
    let valid = expected.size === call.tool_calls.length && !call.invalid_tool_calls?.length;
    while (index < messages.length) {
      const next = messages[index]!;
      if (ToolMessage.isInstance(next)) {
        if (!expected.has(next.tool_call_id) || seen.has(next.tool_call_id)) valid = false;
        seen.add(next.tool_call_id);
      } else {
        const attachmentId = getAgentMessageMetadata(next).toolResultAttachmentCallId;
        if (!HumanMessage.isInstance(next) || typeof attachmentId !== 'string' || !seen.has(attachmentId)) break;
      }
      group.push(next);
      index++;
    }
    if (!valid || seen.size !== expected.size || [...expected].some(id => usedCalls.has(id))
      || group.some(message => !message.id || excludedIds.has(message.id)
        || getAgentMessageMetadata(message).runtimeNotice === 'subagent_budget')) continue;
    retained.push(...group);
    for (const callId of expected) usedCalls.add(callId);
  }
  return retained;
}

function withinContinuationLimit(messages: readonly BaseMessage[]) {
  // Bound retained history even if no model window is configured.
  try {
    const payloadBytes = messages.reduce((total, message) =>
      total + Buffer.byteLength(JSON.stringify(message.toDict())), 0);
    return payloadBytes <= 512 * 1024;
  } catch {
    return false;
  }
}

export const delegationInputSchema = z.object({
  workerInvocation: z.object({
    key: z.string(),
    delegationId: z.string(),
    publicIds: z.array(z.string()),
    inheritedIds: z.array(z.string()),
  }).optional(),
});

export function continueToolHistory(saved: readonly BaseMessage[], publicIds: readonly string[], input: BaseMessage[]) {
  const excluded = new Set([...publicIds, ...input.map(message => message.id!)]);
  const retained = privateToolExchanges(saved, excluded);
  const inputCalls = new Set(input.flatMap(readMessageToolCallIds));
  if (!withinContinuationLimit(retained)
    || retained.some(message => readMessageToolCallIds(message).some(id => inputCalls.has(id)))) return [];
  return retained;
}

/** Use the same channel defaults as a fresh Agent on each settled delegation's successor. */
export function freshExecutionState(state: AnyStateSchema | undefined, middleware: AnyAgentMiddleware[]) {
  const fields: StateSchemaFields = { ...state?.fields };
  for (const { stateSchema } of middleware) {
    if (StateSchema.isInstance(stateSchema)) Object.assign(fields, stateSchema.fields);
    else if (isInteropZodObject(stateSchema)) Object.assign(fields, getInteropZodObjectShape(stateSchema));
  }
  const defaults: Record<string, unknown> = {};
  for (const [name, channel] of Object.entries(new StateSchema(fields).getChannels())) {
    const field = fields[name];
    if (UntrackedValue.isInstance(field)) continue;
    // A custom channel without a fresh default still needs invocation-scoped execution.
    if (!channel.isAvailable()) return undefined;
    const initial = channel.get();
    defaults[name] = ReducedValue.isInstance(field) || DeltaValue.isInstance(field) ? new Overwrite(initial) : initial;
  }
  return defaults;
}
