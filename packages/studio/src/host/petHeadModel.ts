import { addAbortListener } from 'node:events';
import type { AIMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, END } from '@langchain/langgraph';
import { z } from 'zod';
import { incompleteToolResponse } from 'pinpawo/host-runtime';
import type { StudioModelEndpoint } from '../studioContract';
import type { HeadDispatchInput, HeadInput, HeadResponse } from './petHead';
import { headDispatchMessages, headRelevanceMessages, headSummaryMessages } from './petHeadPrompts';

export type HeadRelevanceDiagnostic = {
  petId: string; channelId: string; messageId: string;
  outcome: 'related' | 'unrelated' | 'error'; attempts: number; code?: string;
};

export function createHeadRouteTools(
  report: (input: HeadInput, outcome: 'unrelated' | 'related') => void,
) {
  return [
    tool((_, { state: { input } }: ToolRuntime<{ input: HeadInput }>) => {
      report(input, 'unrelated');
      return new Command({ goto: END });
    }, {
      name: 'pet_head_ignore',
      description: 'End without responding when the current message does not concern this Pet.',
      schema: z.object({}).strict(),
    }),
    tool((_, { state: { input } }: ToolRuntime<{ input: HeadInput }>) => {
      report(input, 'related');
      return new Command({ goto: 'prepareResponse' });
    }, {
      name: 'pet_head_handle_message',
      description: 'Handle a message that concerns this Pet. This does not submit work.',
      schema: z.object({}).strict(),
    }),
  ];
}

export function createHeadResponseTools<State>(handlers: {
  readSession: (runtime: ToolRuntime<State>) => Promise<Command>;
  respond: (response: HeadResponse, runtime: ToolRuntime<State>) => Promise<void>;
}) {
  const readSession = tool(async (_, runtime: ToolRuntime<State>) => handlers.readSession(runtime), {
    name: 'pet_head_read_session',
    description: 'Read the latest available Session progress for this Pet. Use when the user asks about ongoing work and the provided facts are not enough to answer accurately. This does not submit, stop, or change work.',
    schema: z.object({}).strict(),
  });
  const respond = tool(async (response, runtime: ToolRuntime<State>) => {
    await handlers.respond(response, runtime);
    return new Command({ goto: END });
  }, {
    name: 'pet_head_respond',
    description: 'Handle the current message. Submit work for execution when the user needs a result that requires action or evidence beyond the supplied context, including searching older Channel history or continuing earlier work. Answer or report what is known without submitting work if that satisfies the request. If both are needed, do both.',
    schema: z.object({
      shouldDispatch: z.boolean().describe('Whether to submit the original message for execution. True requests submission; it does not confirm acceptance, start, or completion.'),
      reply: z.union([z.string(), z.null()]).describe('What to say to the user now, or null if no reply is needed. A reply can accompany submission.'),
    }).strict(),
  });
  return { readSession, respond };
}

export class HeadDecisionFailure extends Error {
  constructor(readonly code: string) { super('Invalid Pet Head model output.'); }
}

type HeadRouteTools = ReturnType<typeof createHeadRouteTools>;
type HeadResponseTools = ReturnType<typeof createHeadResponseTools>;
type HeadChatClient = ReturnType<NonNullable<StudioModelEndpoint['createChatModel']>>;

async function requestToolCall(
  model: HeadChatClient,
  tools: (HeadRouteTools[number] | HeadResponseTools[keyof HeadResponseTools])[],
  messages: Array<[string, string]>,
  signal: AbortSignal,
): Promise<AIMessage> {
  if (!model.bindTools) throw new Error('The configured Pet Head model cannot bind tools.');
  // Thinking endpoints can reject forced tool selection; validate the returned call instead.
  const response = await model.bindTools(tools, { tool_choice: 'auto' }).invoke(messages, { signal });
  signal.throwIfAborted();
  const failure = incompleteToolResponse(response);
  if (failure) throw new HeadDecisionFailure(failure);
  // ToolNode runs all calls it receives. This Graph permits at most one per turn.
  if ((response.tool_calls?.length ?? 0) > 1 || response.invalid_tool_calls?.length) {
    throw new HeadDecisionFailure('invalid_tool');
  }
  return response;
}

/** One lazy client for the active Head. Each stage binds only its own tools. */
export function createHeadModel(resolve: () => StudioModelEndpoint) {
  let cached: HeadChatClient | undefined;
  function client() {
    if (cached) return cached;
    const endpoint = resolve();
    if (!endpoint.createChatModel) throw new Error('The configured model cannot create a Pet Head model.');
    return cached = endpoint.createChatModel({ maxRetries: 0, preferDeterministic: true, streaming: false });
  }

  async function chooseRoute(input: HeadInput, signal: AbortSignal, tools: HeadRouteTools): Promise<AIMessage> {
    signal.throwIfAborted();
    return requestToolCall(client(), tools, headRelevanceMessages(input), signal);
  }

  async function chooseResponse(input: HeadDispatchInput, signal: AbortSignal, tools: HeadResponseTools): Promise<AIMessage> {
    signal.throwIfAborted();
    return requestToolCall(client(), input.canReadSession ? [tools.readSession, tools.respond] : [tools.respond], headDispatchMessages(input), signal);
  }

  /** Optional presentation only. A slow or unavailable model must not swallow a finished reply. */
  async function summarizeReply(body: string, signal: AbortSignal): Promise<string | undefined> {
    if (signal.aborted) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    let listener: Disposable | undefined;
    try {
      // Do not bind the decision tools. Race even providers which ignore cancellation.
      const result = await Promise.race([
        new Promise<undefined>(resolve => { listener = addAbortListener(deadline, () => resolve(undefined)); }),
        client().invoke(headSummaryMessages(body), { signal: deadline }),
      ]);
      if (!result || deadline.aborted || incompleteToolResponse(result) ||
        result.tool_calls?.length || result.invalid_tool_calls?.length) return;
      const summary = result.text.trim();
      if (summary && summary.length <= 600 && summary.length < body.trim().length) return summary;
    } catch {
      // The canonical Channel message is independent of this optional preview.
    } finally {
      listener?.[Symbol.dispose]();
    }
  }

  return { chooseRoute, chooseResponse, summarizeReply };
}
