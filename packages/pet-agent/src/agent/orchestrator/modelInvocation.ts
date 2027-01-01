import { randomUUID } from 'node:crypto';
import { AIMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { readMessageToolCallIds } from '../../utils/messages';
import { checkModelToolCalls, rewriteToolCalls, ToolCallProtocolError } from './toolCallProtocol';
import { toolProtocolSafeMessages } from '../messages';
import { getAgentRuntimeContext } from '../../runtime/context';
import { composeSystemPrompt } from '../../prompts/systemPrompt';

type InvokableMessageModel<TOutput extends BaseMessage> = {
  invoke(
    messages: BaseMessage[],
    runnableConfig?: RunnableConfig,
  ): Promise<TOutput>;
};

export function prepareModelResponse(
  response: AIMessage,
  history: readonly BaseMessage[],
  reservedToolCallIds: readonly string[] = [],
): AIMessage {
  const message = checkModelToolCalls(response);
  const calls = message.tool_calls;
  if (!calls?.length) return message;

  // Separate from batch validation. Keep the existing history guard until
  // consumers can distinguish already-settled receipts from a fresh call.
  const used = new Set([...reservedToolCallIds, ...history.flatMap(readMessageToolCallIds)]);
  if (!calls.some(call => used.has(call.id!))) return message;
  return rewriteToolCalls(message, new Map(calls.map(call => [
    call, used.has(call.id!) ? { ...call, id: `call_${randomUUID()}` } : call,
  ])));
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
      const reply = prepareModelResponse(response, history, reservedToolCallIds);
      if (!reply.id || !history.some(message => message.id === reply.id)) return reply;
      const appended = new AIMessage({
        id: randomUUID(), name: reply.name, tool_calls: reply.tool_calls,
        content: Array.isArray(reply.content) ? [...reply.content] : reply.content,
        invalid_tool_calls: reply.invalid_tool_calls, additional_kwargs: reply.additional_kwargs,
        response_metadata: reply.response_metadata, usage_metadata: reply.usage_metadata,
      });
      if (appended.tool_calls?.length !== reply.tool_calls?.length) {
        throw new ToolCallProtocolError('Changing the message ID introduced additional tool calls.');
      }
      return appended;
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
  return AIMessage.isInstance(response) ? prepareModelResponse(response, input.history ?? input.messages) : response;
}
