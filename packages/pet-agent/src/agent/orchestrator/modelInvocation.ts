import { randomUUID } from 'node:crypto';
import { AIMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { isToolCallContentBlock, readMessageToolCallIds } from '../../utils/messages';
import { toolProtocolSafeMessages } from '../messages';
import { getAgentRuntimeContext } from '../../runtime/context';
import { composeSystemPrompt } from '../../prompts/systemPrompt';

type InvokableMessageModel<TOutput extends BaseMessage> = {
  invoke(
    messages: BaseMessage[],
    runnableConfig?: RunnableConfig,
  ): Promise<TOutput>;
};

/**
 * Give every tool call in a model response an ID that is unique in its history.
 *
 * Tool results pair with calls by ID across a history that spans runs, so the
 * ID is settled once, where the call is born. Provider IDs are kept as they
 * are; only a missing ID, or one the history or this response already uses
 * (some providers number calls per turn), gets a fresh one. A streamed message
 * repeats each call in its content blocks and raw `additional_kwargs`, so a
 * replaced ID is replaced in all of them and the message stays one shape.
 */
export function assignToolCallIds<T extends BaseMessage>(
  response: T,
  history: readonly BaseMessage[],
  reservedToolCallIds: readonly string[] = [],
): T {
  if (!AIMessage.isInstance(response) || !response.tool_calls?.length) return response;
  const used = new Set([...reservedToolCallIds, ...history.flatMap(readMessageToolCallIds)]);
  const toolCalls = response.tool_calls.map((call) => {
    if (call.id && !used.has(call.id)) {
      used.add(call.id);
      return call;
    }
    const id = `call_${randomUUID()}`;
    used.add(id);
    return { ...call, id };
  });
  if (toolCalls.every((call, index) => call === response.tool_calls![index])) return response;
  // The block and raw copies list the same calls in the same order.
  const renamed = (blocks: unknown[], isCall: (block: unknown) => boolean) => {
    if (blocks.filter(isCall).length !== toolCalls.length) return blocks;
    let index = 0;
    return blocks.map((block) => isCall(block) ? { ...(block as object), id: toolCalls[index++]!.id } : block);
  };
  const content = Array.isArray(response.content)
    ? renamed(response.content, isToolCallContentBlock) as typeof response.content
    : response.content;
  const rawCalls = response.additional_kwargs?.tool_calls;
  return new AIMessage({
    ...response,
    content,
    additional_kwargs: Array.isArray(rawCalls)
      ? { ...response.additional_kwargs, tool_calls: renamed(rawCalls, () => true) as typeof rawCalls }
      : response.additional_kwargs,
    tool_calls: toolCalls,
  }) as unknown as T;
}

/**
 * Filter incomplete tool pairs and order linked attachments only in model input,
 * never in canonical state. Check new responses against the full agent state
 * and any call IDs reserved outside it (e.g. Root history hidden from Supervisor).
 */
export function createToolProtocolMiddleware(reservedToolCallIds: readonly string[] = []) {
  return createMiddleware({
    name: 'ToolProtocol',
    wrapModelCall: async (request, handler) => {
      const response = await handler({
        ...request,
        messages: toolProtocolSafeMessages(request.messages),
      });
      if (!AIMessage.isInstance(response)) return response;
      const history = request.state.messages;
      // Even a final answer must append. Reusing an action's message ID would
      // replace it in place and leave its receipt as the last message.
      const reply = response.id && history.some(message => message.id === response.id)
        ? new AIMessage({ ...response, id: randomUUID() }) : response;
      return assignToolCallIds(reply, history, reservedToolCallIds);
    },
  });
}

export const toolProtocolMiddleware = createToolProtocolMiddleware();

/** Apply the same model-input tool pairing as createAgent. */
export async function invokeOrchestratorModel<TOutput extends BaseMessage>(
  model: InvokableMessageModel<TOutput>,
  input: {
    systemMessage: SystemMessage;
    messages: readonly BaseMessage[];
    /** Every message the response's tool call IDs must not collide with; defaults to `messages`. */
    history?: readonly BaseMessage[];
  },
  runnableConfig?: LangGraphRunnableConfig,
) {
  const response = await model.invoke([
    composeSystemPrompt(input.systemMessage, getAgentRuntimeContext(runnableConfig)),
    ...toolProtocolSafeMessages(input.messages),
  ], runnableConfig);
  return assignToolCallIds(response, input.history ?? input.messages);
}
