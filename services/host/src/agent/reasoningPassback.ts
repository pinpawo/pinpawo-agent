import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type { ChatGenerationChunk, ChatResult } from '@langchain/core/outputs';
import { AIMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import {
  ChatOpenAI,
  ChatOpenAICompletions,
  type ChatOpenAICompletionsCallOptions,
  type ChatOpenAIFields,
  convertMessagesToCompletionsMessageParams,
} from '@langchain/openai';
import { inferLlmModelPreset } from '../config/llmModelPresets';

// DeepSeek's Chat Completions thinking mode requires previous reasoning_content
// when tools are supplied. LangChain currently drops it while serializing:
// https://api-docs.deepseek.com/guides/thinking_mode/
// https://github.com/langchain-ai/langchainjs/issues/10883
// Remove this workaround when the installed adapter round-trips reasoning in
// invoke, legacy streaming and native event streaming with the tests passing.
const SOURCE_MESSAGES = Symbol('pinpawo.reasoningPassback.sourceMessages');
const V3_REASONING = Symbol('pinpawo.reasoningPassback.v3Reasoning');
const EMPTY_REASONING = 'pinpawo_empty_reasoning_content';

type CompletionsMessageParam = ReturnType<typeof convertMessagesToCompletionsMessageParams>[number];
type ChatModelEvents = ReturnType<ChatOpenAICompletions['_streamChatModelEvents']>;

type V3Reasoning = { explicitEmpty: boolean; hasText: boolean };
type CompletionsChunk = { choices?: Array<{ delta?: { reasoning_content?: unknown; reasoning?: unknown } }> };
type CallOptions = ChatOpenAICompletionsCallOptions & {
  [SOURCE_MESSAGES]?: BaseMessage[];
  [V3_REASONING]?: V3Reasoning;
};

function withSourceMessages(options: CallOptions, messages: BaseMessage[]): CallOptions {
  return {
    ...options,
    [SOURCE_MESSAGES]: messages,
    // The non-streaming path forwards only `options.options` as request options.
    options: { ...options.options, [SOURCE_MESSAGES]: messages } as CallOptions['options'],
  };
}

export function readReasoningContent(message: BaseMessage): string | undefined {
  if (!AIMessage.isInstance(message)) return undefined;
  const fromKwargs = message.additional_kwargs?.reasoning_content;
  if (typeof fromKwargs === 'string' && fromKwargs.length > 0) return fromKwargs;
  const fromBlocks = Array.isArray(message.content) ? message.content
    .map(block => (block as { type?: unknown; reasoning?: unknown }))
    .filter(block => block.type === 'reasoning' && typeof block.reasoning === 'string')
    .map(block => block.reasoning as string)
    .join('') : '';
  if (fromBlocks.length > 0) return fromBlocks;
  if (fromKwargs === '' || message.response_metadata[EMPTY_REASONING] === true) return '';
}

function readCompletionsReasoning(message: BaseMessage, model: string): string | undefined {
  const reasoning = readReasoningContent(message);
  if (reasoning !== undefined || !AIMessage.isInstance(message)) return reasoning;
  const metadata = message.additional_kwargs?.pinpawo as { synthetic?: unknown; runtimeNotice?: unknown } | undefined;
  // This assistant tool call was written by the runtime, not by the model.
  // Encode the absence of reasoning without inventing content or masking a missing model field.
  if (metadata?.synthetic === true && metadata.runtimeNotice === 'subagent_budget'
    && inferLlmModelPreset(model)?.provider === 'deepseek') return '';
}

export function buildCompletionsMessagesWithReasoning(
  messages: BaseMessage[],
  model: string,
  options: { preserveSystemRole?: boolean; originalMessages?: CompletionsMessageParam[] } = {},
): CompletionsMessageParam[] {
  let offset = 0;
  return messages.flatMap(message => {
    const convertedMessages = convertMessagesToCompletionsMessageParams({ messages: [message], model });
    // Preserve the adapter's actual request, including any other transformations.
    const [converted, ...rest] = options.originalMessages
      ? options.originalMessages.slice(offset, offset + convertedMessages.length)
      : convertedMessages;
    offset += convertedMessages.length;
    // Some OpenAI reasoning models are converted to developer automatically.
    // Preserve the legacy Channel routing wire role only for actual SystemMessages.
    const first = options.preserveSystemRole && SystemMessage.isInstance(message) && converted?.role === 'developer'
      ? { ...converted, role: 'system' as const }
      : converted;
    const reasoning = readCompletionsReasoning(message, model);
    return first?.role === 'assistant' && reasoning !== undefined
      ? [{ ...first, reasoning_content: reasoning }, ...rest]
      : [first, ...rest].filter(Boolean);
  });
}

/**
 * Normalize DeepSeek cache hits for @langchain/openai 1.6.0 / Core 1.2.13.
 * When a legacy stream chunk carries both choices and usage, its raw usage is
 * counted twice during concatenation, while normalized usage stays correct but
 * omits prompt_cache_hit_tokens. The usage reader cannot combine those reports.
 * A separate terminal usage chunk already works without this normalization.
 * Remove when the official adapter's combined choices/usage regression retains
 * accurate cache hits without this normalization.
 */
export function normalizeCompletionsCacheUsage<T>(response: T): T {
  if (!response || typeof response !== 'object') return response;
  const record = response as Record<string, unknown>;
  const usage = record.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage.prompt_cache_hit_tokens !== 'number'
    || !Number.isSafeInteger(usage.prompt_cache_hit_tokens) || usage.prompt_cache_hit_tokens < 0) return response;
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  if (details?.cached_tokens != null) return response;
  return { ...response, usage: { ...usage, prompt_tokens_details: {
    ...details, cached_tokens: details?.cached_tokens ?? usage.prompt_cache_hit_tokens,
  } } };
}

async function normalizeCompletionsResponse(result: Promise<unknown>) {
  const response = await result;
  if (response && typeof response === 'object' && Symbol.asyncIterator in response) {
    return (async function* () {
      for await (const chunk of response as AsyncIterable<unknown>) yield normalizeCompletionsCacheUsage(chunk);
    })();
  }
  return normalizeCompletionsCacheUsage(response);
}

async function* trackV3Reasoning(
  stream: Promise<AsyncIterable<CompletionsChunk>>,
  state: V3Reasoning,
) {
  for await (const chunk of await stream) {
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.reasoning_content === '') state.explicitEmpty = true;
    const text = delta?.reasoning_content ?? delta?.reasoning;
    if (typeof text === 'string' && text.length > 0) state.hasText = true;
    yield chunk;
  }
}

export class ReasoningPassbackCompletions extends ChatOpenAICompletions {
  constructor(fields: ChatOpenAIFields, private readonly passbackOptions: { legacyMaxTokens?: boolean; preserveSystemRole?: boolean } = {}) {
    super(fields);
  }

  override invocationParams(
    options?: this['ParsedCallOptions'],
    extra?: { streaming?: boolean },
  ): ReturnType<ChatOpenAICompletions['invocationParams']> {
    const params = super.invocationParams(options, extra);
    if (this.passbackOptions.legacyMaxTokens && params.max_completion_tokens !== undefined) {
      params.max_tokens = params.max_completion_tokens;
      delete params.max_completion_tokens;
    }
    return params;
  }

  override _generate(
    messages: BaseMessage[],
    options: CallOptions,
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    return super._generate(messages, withSourceMessages(options, messages), runManager);
  }

  override _streamResponseChunks(
    messages: BaseMessage[],
    options: CallOptions,
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    return super._streamResponseChunks(messages, withSourceMessages(options, messages), runManager);
  }

  override async *_streamChatModelEvents(
    messages: BaseMessage[],
    options: CallOptions,
    runManager?: CallbackManagerForLLMRun,
  ): ChatModelEvents {
    const state: V3Reasoning = { explicitEmpty: false, hasText: false };
    const callOptions = { ...withSourceMessages(options, messages), [V3_REASONING]: state };
    for await (const event of super._streamChatModelEvents(messages, callOptions, runManager)) {
      // Native streaming elides empty deltas. Save presence without adding a content block.
      if (event.event === 'message-finish' && state.explicitEmpty && !state.hasText) {
        yield { ...event, responseMetadata: { ...event.responseMetadata, [EMPTY_REASONING]: true } };
      } else {
        yield event;
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override completionWithRetry(request: any, requestOptions?: any): any {
    const { [SOURCE_MESSAGES]: source, [V3_REASONING]: state, ...rest } = requestOptions ?? {};
    const messages: BaseMessage[] | undefined = source;
    const needsRewrite = messages?.some(message => readCompletionsReasoning(message, this.model) !== undefined
      || (this.passbackOptions.preserveSystemRole && SystemMessage.isInstance(message)));
    const response = normalizeCompletionsResponse(super.completionWithRetry(
      messages && needsRewrite ? { ...request, messages: buildCompletionsMessagesWithReasoning(messages, this.model, {
        preserveSystemRole: this.passbackOptions.preserveSystemRole, originalMessages: request.messages,
      }) } : request,
      rest,
    ));
    return state ? trackV3Reasoning(response as Promise<AsyncIterable<CompletionsChunk>>, state) : response;
  }
}

/** Every Chat Completions model in the repo, runtime and evals alike, is built here. */
export function createReasoningPassbackChatOpenAI(fields: ChatOpenAIFields): ChatOpenAI {
  return new ChatOpenAI({
    ...fields,
    completions: new ReasoningPassbackCompletions(fields),
  });
}
