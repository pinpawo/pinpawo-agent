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
    description: 'Read only the observed execution’s activity when needed for progress. Call alone, at most once.',
    schema: z.object({}).strict(),
  },
  submit: {
    name: 'pet_head_submit_work',
    description: 'Submit authorized work to Dispatch when action or more evidence is needed. Defaults to the original message.',
    schema: z.object({
      replacePending: z.boolean().optional().describe('Only when the human explicitly asks to do this first. Replace older unstarted requests on admission, without interrupting work or setting execution order.'),
      excerpts: z.array(z.string().min(1)).min(1).optional().describe('For mixed human requests, copy the independent work and all constraints verbatim in source order. Exclude stop instructions. Required with a stop.'),
    }).strict(),
  },
  stop: {
    name: 'pet_head_stop_work',
    description: 'Use Dispatch to stop the observed execution only on explicit human request. An accepted stop also clears this Pet’s pending requests.',
    schema: z.object({
      sourceMessageId: z.string().min(1).optional().describe('Copy the running execution’s public messageId exactly. Omit only for work without a source message.'),
    }).strict(),
  },
  respond: {
    name: 'pet_head_respond',
    description: 'Reply in the Channel from known facts or ask for clarification. This has no execution effect.',
    schema: z.object({
      reply: z.union([z.string(), z.null()]).describe('Brief factual reply, or null for silence. Do not predict action outcomes.'),
    }).strict(),
  },
};

export type HeadResponse = z.infer<typeof headResponseTools.respond.schema>;
export type HeadStopIntent = z.infer<typeof headResponseTools.stop.schema>;
type HeadSubmission = z.infer<typeof headResponseTools.submit.schema>;
const combinable = new Set([headResponseTools.stop.name, headResponseTools.submit.name, headResponseTools.respond.name]);

/** Validate the complete model output before performing any effects. */
export function parseHeadCalls(input: HeadDispatchInput, output: AIMessage) {
  if (output.invalid_tool_calls?.length) throw new HeadDecisionFailure('invalid_tool');
  const calls = output.tool_calls ?? [];
  const tools = headResponseTools;
  let stop: HeadStopIntent | undefined;
  let submit: HeadSubmission | undefined;
  let response: HeadResponse | undefined;
  for (const call of calls) {
    if (call.name === tools.readSession.name && input.canReadSession && calls.length === 1) {
      tools.readSession.schema.parse(call.args);
      return { readSession: true } as const;
    }
    if (call.name === tools.stop.name && input.canStop && !stop) {
      stop = tools.stop.schema.parse(call.args);
    } else if (call.name === tools.submit.name && !submit) {
      submit = tools.submit.schema.parse(call.args);
    } else if (call.name === tools.respond.name && !response) {
      response = tools.respond.schema.parse(call.args);
    } else {
      throw new HeadDecisionFailure('invalid_tool');
    }
  }
  const excerpts = submit?.excerpts;
  if (stop && submit && !excerpts) throw new HeadDecisionFailure('malformed');
  if (excerpts) {
    const { author, body } = input.message;
    if (author.kind !== 'human' || excerpts.join('').replace(/\s/g, '') === body.replace(/\s/g, '')) {
      throw new HeadDecisionFailure('malformed');
    }
    let offset = 0;
    for (const text of excerpts) {
      const start = body.indexOf(text, offset);
      if (start < 0 || !text.trim()) throw new HeadDecisionFailure('malformed');
      offset = start + text.length;
    }
  }
  return { readSession: false, stop, submit, response } as const;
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
  if (response.invalid_tool_calls?.length || names.size !== calls.length
    || calls.some(call => !tools.some(tool => tool.name === call.name))
    || (calls.length > 1 && calls.some(call => !combinable.has(call.name)))) {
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
    return requestToolCall(client(), [
      ...(input.canReadSession ? [tools.readSession] : []),
      tools.submit, ...(input.canStop ? [tools.stop] : []), tools.respond,
    ], headDispatchMessages(input), signal);
  }

  return { chooseRoute, chooseResponse };
}
