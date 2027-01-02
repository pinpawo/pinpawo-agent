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

/** Worker dispatch still checks prior receipts when selecting pending calls. */
export function prepareModelResponse(
  response: AIMessage, history: readonly BaseMessage[], reserved?: ReadonlySet<string>,
): AIMessage {
  const message = checkModelToolCalls(response);
  const calls = message.tool_calls;
  if (!calls?.length) return message;

  const used = new Set(history.flatMap(readMessageToolCallIds));
  const taken = (id: string) => used.has(id) || reserved?.has(id);
  if (!calls.some(call => taken(call.id!))) return message;
  return rewriteToolCalls(message, new Map(calls.map(call => [
    call, taken(call.id!) ? { ...call, id: `call_${randomUUID()}` } : call,
  ])));
}

// LangGraph replaces a row with a matching message ID, even for a final
// answer. Keep every new model turn append-only without changing its call IDs.
function ensureNewMessageId(
  reply: AIMessage,
  history: readonly BaseMessage[],
  rootMessageIds?: ReadonlySet<string>,
): AIMessage {
  // LangGraph fills missing IDs but treats an empty string as a replacement key.
  const id = reply.id;
  if (id === undefined || id === null) return reply;
  if (id !== '' && !rootMessageIds?.has(id) && !history.some(message => message.id === id)) return reply;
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
}

/**
 * Filter incomplete tool pairs and order linked attachments only in model input,
 * never in canonical state. Check message IDs before publishing the response.
 */
function createToolProtocolMiddleware(
  prepareCalls: typeof prepareModelResponse,
  rootMessageIds?: ReadonlySet<string>,
) {
  return createMiddleware({
    name: 'ToolProtocol',
    wrapModelCall: async (request, handler) => {
      const response = await handler({
        ...request,
        messages: toolProtocolSafeMessages(request.messages),
      });
      if (!AIMessage.isInstance(response)) return response;
      const history = request.state.messages;
      return ensureNewMessageId(prepareCalls(response, history), history, rootMessageIds);
    },
  });
}

export const toolProtocolMiddleware = createToolProtocolMiddleware(prepareModelResponse);

// Some native dispatches are rendered as text in the Worker view. Keep the
// original call IDs reserved even though they no longer appear as tool calls.
export function createWorkerToolProtocolMiddleware(messages: readonly BaseMessage[]) {
  const reserved = new Set(messages.flatMap(readMessageToolCallIds));
  return createToolProtocolMiddleware((response, history) => prepareModelResponse(response, history, reserved));
}

export function createSupervisorToolProtocolMiddleware(rootMessages: readonly BaseMessage[]) {
  // Supervisor writes back to Root even when its model sees only a subset of the rows.
  const rootMessageIds = new Set(rootMessages.map(message => message.id).filter(id => id !== undefined));
  return createToolProtocolMiddleware(checkModelToolCalls, rootMessageIds);
}

/** Apply the same model-input tool pairing as createAgent. */
export async function invokeOrchestratorModel<TOutput extends BaseMessage>(
  model: InvokableMessageModel<TOutput>,
  input: {
    systemMessage: SystemMessage;
    messages: readonly BaseMessage[];
    /** Check message.id against the full state, including rows hidden from the model. */
    history?: readonly BaseMessage[];
  },
  runnableConfig?: LangGraphRunnableConfig,
) {
  const response = await model.invoke([
    composeSystemPrompt(input.systemMessage, getAgentRuntimeContext(runnableConfig)),
    ...toolProtocolSafeMessages(input.messages),
  ], runnableConfig);
  if (!AIMessage.isInstance(response)) return response;
  return ensureNewMessageId(checkModelToolCalls(response), input.history ?? input.messages);
}
