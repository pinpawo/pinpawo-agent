import { AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, END } from '@langchain/langgraph';
import { z } from 'zod';
import type { StudioModelEndpoint } from '../studioContract';
import type { HeadDispatchDecision, HeadDispatchInput, HeadInput } from './petHead';
import { headDispatchMessages, headRelevanceMessages } from './petHeadPrompts';

export type HeadRelevanceDiagnostic = {
  petId: string; channelId: string; messageId: string;
  outcome: 'related' | 'unrelated' | 'error'; attempts: number; code?: string;
};

export const headRouteTools = [
  tool(() => new Command({ goto: END }), {
    name: 'pet_head_ignore',
    description: 'End without responding when the current message does not concern this Pet.',
    schema: z.object({}).strict(),
  }),
  tool(() => new Command({ goto: 'dispatch' }), {
    name: 'pet_head_route_dispatch',
    description: 'Handle a message that concerns this Pet. Enter the next stage to decide how to respond; this does not enqueue work.',
    schema: z.object({}).strict(),
  }),
];

const dispatchTool = tool(decision => decision, {
  name: 'pet_head_dispatch',
  description: 'Return how to handle the current message. Submit work for execution when the user needs it done, including continuing or revising earlier work. Answer or report what is known without submitting work if that satisfies the request. If both are needed, do both.',
  schema: z.object({
    shouldDispatch: z.boolean().describe('Whether to submit the original message for execution. True requests submission; it does not confirm acceptance, start, or completion.'),
    reply: z.union([z.string(), z.null()]).describe('What to say to the user now, or null if no reply is needed. A reply can accompany submission.'),
  }).strict(),
});

export class HeadDecisionFailure extends Error {
  constructor(readonly code: string) { super('Invalid Pet Head model output.'); }
}

function failedFinish(message: AIMessage): 'truncated' | 'refusal' | undefined {
  const { finish_reason, stop_reason } = message.response_metadata;
  const reason = finish_reason ?? stop_reason;
  if (reason === 'length' || reason === 'max_tokens') return 'truncated';
  if (reason === 'content_filter' || reason === 'refusal' || reason === 'safety') return 'refusal';
}

type HeadChatClient = ReturnType<NonNullable<StudioModelEndpoint['createChatModel']>>;

async function requestToolCall(
  model: HeadChatClient,
  tools: (typeof headRouteTools[number] | typeof dispatchTool)[],
  messages: Array<[string, string]>,
  signal: AbortSignal,
): Promise<AIMessage> {
  if (!model.bindTools) throw new Error('The configured Pet Head model cannot bind tools.');
  const response = await model.bindTools(tools, { tool_choice: tools.length === 1 ? tools[0]!.name : 'required' }).invoke(messages, { signal });
  signal.throwIfAborted();
  if (!AIMessage.isInstance(response)) throw new HeadDecisionFailure('malformed');
  const failure = failedFinish(response);
  if (failure) throw new HeadDecisionFailure(failure);
  const calls = response.tool_calls ?? [];
  if (response.invalid_tool_calls?.length || calls.length !== 1 || !tools.some(tool => tool.name === calls[0]!.name)) {
    throw new HeadDecisionFailure('invalid_tool');
  }
  return response;
}

/** One lazy client for the active Head. Each stage binds only its own decision tool. */
export function createHeadModel(resolve: () => StudioModelEndpoint) {
  let cached: HeadChatClient | undefined;
  function client() {
    if (cached) return cached;
    const endpoint = resolve();
    if (!endpoint.createChatModel) throw new Error('The configured model cannot create a Pet Head model.');
    return cached = endpoint.createChatModel({ maxRetries: 0, preferDeterministic: true, streaming: false });
  }

  async function chooseRoute(input: HeadInput, signal: AbortSignal): Promise<AIMessage> {
    signal.throwIfAborted();
    return requestToolCall(client(), headRouteTools, headRelevanceMessages(input), signal);
  }

  async function decideDispatch(input: HeadDispatchInput, signal: AbortSignal): Promise<HeadDispatchDecision> {
    try {
      signal.throwIfAborted();
      const response = await requestToolCall(client(), [dispatchTool], headDispatchMessages(input), signal);
      // This terminal tool returns the decision, not a ToolMessage for another model turn.
      return await dispatchTool.invoke(response.tool_calls![0]!.args as HeadDispatchDecision, { signal });
    } catch {
      throw new Error(signal.aborted ? 'Pet Head dispatch judgment aborted.' : 'Invalid Pet Head dispatch judgment.');
    }
  }

  return { chooseRoute, decideDispatch };
}
