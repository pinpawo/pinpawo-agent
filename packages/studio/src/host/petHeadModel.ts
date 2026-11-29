import { AIMessage } from '@langchain/core/messages';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { z } from 'zod';
import type { StudioModelEndpoint } from '../studioContract';
import type { HeadDispatchDecision, HeadDispatchInput, HeadInput, HeadRelevance } from './petHead';
import { headDispatchMessages, headRelevanceMessages } from './petHeadPrompts';

export type HeadRelevanceDiagnostic = {
  petId: string; channelId: string; messageId: string;
  outcome: 'related' | 'unrelated' | 'error'; attempts: number; code?: string;
};

const relevanceSchema = z.object({ relevant: z.boolean() }).strict();
const dispatchSchema = z.object({
  shouldDispatch: z.boolean().describe('Whether to submit the original message for execution. True requests submission; it does not confirm acceptance, start, or completion.'),
  reply: z.union([z.string(), z.null()]).describe('What to say to the user now, or null if no reply is needed. A reply can accompany submission.'),
}).strict().describe(
  'Return how to handle the current message. Submit work for execution when the user needs it done, including continuing or revising earlier work. Answer or report what is known without submitting work if that satisfies the request. If both are needed, do both.',
);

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

/** One lazy client for the active Head. Each structured call binds only its own contract. */
export function createHeadModel(resolve: () => StudioModelEndpoint, options: { onDiagnostic?: (event: HeadRelevanceDiagnostic) => void } = {}) {
  let cached: { method: NonNullable<StudioModelEndpoint['structuredOutputMethod']>; model: HeadChatClient } | undefined;
  function client() {
    if (cached) return cached;
    const endpoint = resolve();
    if (!endpoint.createChatModel) throw new Error('The configured model cannot create a Pet Head model.');
    const model = endpoint.createChatModel({ maxRetries: 0, preferDeterministic: true, streaming: false });
    const method = endpoint.structuredOutputMethod ?? 'jsonMode';
    return cached = { method, model };
  }

  async function runStructured<Schema extends typeof relevanceSchema | typeof dispatchSchema>(
    name: string,
    schema: Schema,
    messages: (format: string) => Array<[string, string]>,
    signal: AbortSignal,
    onInvoke?: () => void,
  ): Promise<z.infer<Schema>> {
    signal.throwIfAborted();
    const { method, model } = client();
    const structured = model.withStructuredOutput(schema, { name, method, includeRaw: true });
    // JSON mode carries no schema on the wire; only this mode needs a prompt copy.
    const format = method === 'jsonMode'
      ? 'Return only a JSON object matching this schema:\n' + JSON.stringify(toJsonSchema(schema), (key, value) => key === '$schema' ? undefined : value)
      : method === 'functionCalling' ? 'Return the result using the provided tool.' : '';
    const prompt = messages(format);
    onInvoke?.();
    const { raw, parsed } = await structured.invoke(prompt, { signal });
    signal.throwIfAborted();
    if (!AIMessage.isInstance(raw)) throw new StructuredFailure('malformed');
    const failure = failedFinish(raw);
    if (failure) throw new StructuredFailure(failure);
    const tools = raw.tool_calls ?? [];
    if (raw.invalid_tool_calls?.length ||
      (method === 'functionCalling' ? tools.length !== 1 || tools[0]!.name !== name : tools.length !== 0)) {
      throw new StructuredFailure('invalid_tool');
    }
    const validated = schema.safeParse(parsed);
    if (!validated.success) throw new StructuredFailure('malformed');
    return validated.data as z.infer<Schema>;
  }

  async function assessRelevance(input: HeadInput, signal: AbortSignal): Promise<HeadRelevance> {
    let attempts = 0;
    const report = (event: Pick<HeadRelevanceDiagnostic, 'outcome' | 'code'>) => {
      try { options.onDiagnostic?.({ petId: input.pet.petId, channelId: input.message.channelId, messageId: input.message.messageId, attempts, ...event }); }
      catch { /* Diagnostics cannot change behavior. */ }
    };
    try {
      const result = await runStructured('pet_head_relevance', relevanceSchema, format => headRelevanceMessages(input, format), signal,
        () => { attempts = 1; });
      report({ outcome: result.relevant ? 'related' : 'unrelated' });
      return result;
    } catch (error) {
      report({ outcome: 'error', code: signal.aborted ? 'aborted' : error instanceof StructuredFailure ? error.code : 'provider_error' });
      // Provider errors can contain prompts and credentials. Keep them out of event logs.
      throw new Error(signal.aborted ? 'Pet Head relevance check aborted.' : 'Invalid Pet Head relevance result.');
    }
  }

  async function decideDispatch(input: HeadDispatchInput, signal: AbortSignal): Promise<HeadDispatchDecision> {
    try {
      return await runStructured('pet_head_dispatch', dispatchSchema, format => headDispatchMessages(input, format), signal);
    } catch {
      throw new Error(signal.aborted ? 'Pet Head dispatch judgment aborted.' : 'Invalid Pet Head dispatch judgment.');
    }
  }

  return { assessRelevance, decideDispatch };
}
