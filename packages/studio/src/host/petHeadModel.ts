import type { AIMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, END } from '@langchain/langgraph';
import { z } from 'zod';
import { incompleteToolResponse } from 'pinpawo/host-runtime';
import type { StudioModelEndpoint } from '../studioContract';
import type { HeadDispatchInput, HeadInput } from './petHead';
import { headDispatchMessages, headRelevanceMessages } from './petHeadPrompts';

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

// Response declarations share their schemas with the serial interpreter below.
// They are never passed to ToolNode, which would run sibling calls concurrently.
const headResponseTools = {
  readSession: {
    name: 'pet_head_read_session',
    description: 'Read activity of the observed execution if more evidence is needed. Call alone, at most once.',
    schema: z.object({}).strict(),
  },
  respond: {
    name: 'pet_head_respond',
    description: 'Answer from the available facts and/or submit an independent request for work. Submit when action or further evidence is needed, including searching older Channel history.',
    schema: z.object({
      shouldDispatch: z.boolean().describe('Submit work authorized now. Use false for unresolved conditions, including work conditional on a successful stop.'),
      priority: z.boolean().optional().describe('Only for an explicit human request to do this first. Admission replaces all unstarted Studio inputs for this Pet, including earlier priorities. Running work continues.'),
      independentInput: z.string().trim().min(1).optional().describe('For a mixed human message, copy just the independent work verbatim, including all constraints. Required when also requesting a stop. Omit for a standalone request.'),
      reply: z.union([z.string(), z.null()]).describe('Brief factual answer or clarification, or null. Do not predict the outcome of any action.'),
    }).strict(),
  },
  stop: {
    name: 'pet_head_stop_work',
    description: 'Request a stop of this observed execution only if the human specifically asks. An accepted stop also clears this Pet’s pending Studio inputs.',
    schema: z.object({
      sourceMessageId: z.string().min(1).optional().describe('Copy the running execution’s public messageId exactly. Omit only for work without a source message.'),
    }).strict(),
  },
};

export type HeadResponse = z.infer<typeof headResponseTools.respond.schema>;
export type HeadStopIntent = z.infer<typeof headResponseTools.stop.schema>;

/** Validate the complete model output before performing any effects. */
export function parseHeadCalls(input: HeadDispatchInput, output: AIMessage) {
  const calls = output.tool_calls ?? [];
  const tools = headResponseTools;
  let stop: HeadStopIntent | undefined;
  let response: HeadResponse | undefined;
  for (const call of calls) {
    if (call.name === tools.readSession.name && input.canReadSession && calls.length === 1) {
      tools.readSession.schema.parse(call.args);
      return { readSession: true } as const;
    }
    if (call.name === tools.stop.name && input.canStop && !stop) {
      stop = tools.stop.schema.parse(call.args);
    } else if (call.name === tools.respond.name && !response) {
      response = tools.respond.schema.parse(call.args);
    } else {
      throw new HeadDecisionFailure('invalid_tool');
    }
  }
  const excerpt = response?.independentInput;
  if ((stop && response?.shouldDispatch && !excerpt)
    || (excerpt && (!response?.shouldDispatch || input.message.author.kind !== 'human'
      || !input.message.body.includes(excerpt) || input.message.body.trim() === excerpt))) {
    throw new HeadDecisionFailure('malformed');
  }
  return { readSession: false, stop, response } as const;
}

export class HeadDecisionFailure extends Error {
  constructor(readonly code: string) { super('Invalid Pet Head model output.'); }
}

type HeadRouteTools = ReturnType<typeof createHeadRouteTools>;
type HeadResponseTools = typeof headResponseTools;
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
  const calls = response.tool_calls ?? [];
  const names = new Set(calls.map(call => call.name));
  if (response.invalid_tool_calls?.length || calls.some(call => !tools.some(tool => tool.name === call.name))
    || (calls.length > 1 && !(calls.length === 2 && names.has(headResponseTools.stop.name) && names.has(headResponseTools.respond.name)))) {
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

  async function chooseResponse(input: HeadDispatchInput, signal: AbortSignal): Promise<AIMessage> {
    const tools = headResponseTools;
    signal.throwIfAborted();
    return requestToolCall(client(), [...(input.canReadSession ? [tools.readSession] : []), tools.respond, ...(input.canStop ? [tools.stop] : [])], headDispatchMessages(input), signal);
  }

  return { chooseRoute, chooseResponse };
}
