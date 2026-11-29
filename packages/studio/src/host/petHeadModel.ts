import { AIMessage } from '@langchain/core/messages';
import { tool, ToolInputParsingException } from '@langchain/core/tools';
import { z } from 'zod';
import type { StudioModelEndpoint } from '../studioContract';
import type { HeadDispatchDecision, HeadDispatchInput, HeadInput, HeadRelevance } from './petHead';
import { headDispatchMessages, headRelevanceMessages } from './petHeadPrompts';

export type HeadRelevanceDiagnostic = {
  petId: string; channelId: string; messageId: string;
  outcome: 'related' | 'unrelated' | 'error'; attempts: number; code?: string;
};

const relevanceTool = tool(decision => decision, {
  name: 'pet_head_relevance',
  description: 'Report whether the current message concerns this Pet.',
  schema: z.object({ relevant: z.boolean() }).strict(),
});

const dispatchTool = tool(decision => decision, {
  name: 'pet_head_dispatch',
  description: 'Return how to handle the current message. Submit work for execution when the user needs it done, including continuing or revising earlier work. Answer or report what is known without submitting work if that satisfies the request. If both are needed, do both.',
  schema: z.object({
    shouldDispatch: z.boolean().describe('Whether to submit the original message for execution. True requests submission; it does not confirm acceptance, start, or completion.'),
    reply: z.union([z.string(), z.null()]).describe('What to say to the user now, or null if no reply is needed. A reply can accompany submission.'),
  }).strict(),
});

class StructuredFailure extends Error {
  constructor(readonly code: string) { super('Invalid Pet Head model output.'); }
}

function failedFinish(message: AIMessage): 'truncated' | 'refusal' | undefined {
  const { finish_reason, stop_reason } = message.response_metadata;
  const reason = finish_reason ?? stop_reason;
  if (reason === 'length' || reason === 'max_tokens') return 'truncated';
  if (reason === 'content_filter' || reason === 'refusal' || reason === 'safety') return 'refusal';
}

type HeadChatClient = ReturnType<NonNullable<StudioModelEndpoint['createChatModel']>>;

async function callDecision<Result>(
  model: HeadChatClient,
  decisionTool: {
    name: string;
    description: string;
    schema: z.ZodType<Result>;
    invoke(args: NoInfer<Result>, config: { signal: AbortSignal }): Promise<NoInfer<Result>>;
  },
  messages: Array<[string, string]>,
  signal: AbortSignal,
): Promise<Result> {
  if (!model.bindTools) throw new Error('The configured Pet Head model cannot bind tools.');
  const response = await model.bindTools([decisionTool], { tool_choice: decisionTool.name }).invoke(messages, { signal });
  signal.throwIfAborted();
  if (!AIMessage.isInstance(response)) throw new StructuredFailure('malformed');
  const failure = failedFinish(response);
  if (failure) throw new StructuredFailure(failure);
  const calls = response.tool_calls ?? [];
  if (response.invalid_tool_calls?.length || calls.length !== 1 || calls[0]!.name !== decisionTool.name) {
    throw new StructuredFailure('invalid_tool');
  }
  // Pass arguments, not the full call: this terminal tool returns the decision, not a ToolMessage.
  const decision = await decisionTool.invoke(calls[0]!.args as Result, { signal });
  signal.throwIfAborted();
  return decision;
}

/** One lazy client for the active Head. Each stage binds only its own decision tool. */
export function createHeadModel(resolve: () => StudioModelEndpoint, options: { onDiagnostic?: (event: HeadRelevanceDiagnostic) => void } = {}) {
  let cached: HeadChatClient | undefined;
  function client() {
    if (cached) return cached;
    const endpoint = resolve();
    if (!endpoint.createChatModel) throw new Error('The configured model cannot create a Pet Head model.');
    return cached = endpoint.createChatModel({ maxRetries: 0, preferDeterministic: true, streaming: false });
  }

  async function assessRelevance(input: HeadInput, signal: AbortSignal): Promise<HeadRelevance> {
    let attempts = 0;
    const report = (event: Pick<HeadRelevanceDiagnostic, 'outcome' | 'code'>) => {
      try { options.onDiagnostic?.({ petId: input.pet.petId, channelId: input.message.channelId, messageId: input.message.messageId, attempts, ...event }); }
      catch { /* Diagnostics cannot change behavior. */ }
    };
    try {
      signal.throwIfAborted();
      const model = client();
      const messages = headRelevanceMessages(input);
      attempts = 1;
      const result = await callDecision(model, relevanceTool, messages, signal);
      report({ outcome: result.relevant ? 'related' : 'unrelated' });
      return result;
    } catch (error) {
      const code = signal.aborted ? 'aborted' : error instanceof StructuredFailure ? error.code
        : error instanceof ToolInputParsingException ? 'malformed' : 'provider_error';
      report({ outcome: 'error', code });
      // Provider errors can contain prompts and credentials. Keep them out of event logs.
      throw new Error(signal.aborted ? 'Pet Head relevance check aborted.' : 'Invalid Pet Head relevance result.');
    }
  }

  async function decideDispatch(input: HeadDispatchInput, signal: AbortSignal): Promise<HeadDispatchDecision> {
    try {
      signal.throwIfAborted();
      return await callDecision(client(), dispatchTool, headDispatchMessages(input), signal);
    } catch {
      throw new Error(signal.aborted ? 'Pet Head dispatch judgment aborted.' : 'Invalid Pet Head dispatch judgment.');
    }
  }

  return { assessRelevance, decideDispatch };
}
