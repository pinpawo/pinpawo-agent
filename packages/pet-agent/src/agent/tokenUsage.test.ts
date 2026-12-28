import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from './messages';
import {
  streamOrchestratorGraph,
  type OrchestratorGraph,
} from './createAgentRuntime';
import {
  checkProviderInputWatermark,
  createTokenUsageSnapshot,
  isTokenUsageSnapshot,
  parseTokenUsageSnapshot,
  readLatestProviderInputTokens,
  readMessageTokenUsage,
  readMessagesTokenUsage,
  resolveProviderInputWatermarkTokens,
} from './tokenUsage';

test('parseTokenUsageSnapshot validates canonical token usage snapshots', () => {
  const usage = parseTokenUsageSnapshot({
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    latestInputTokens: 12,
    contextWindow: 64000,
    updatedAt: '2026-06-24T10:00:00.000Z',
    source: 'provider',
    scope: 'run',
  });

  assert.deepEqual(usage, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    latestInputTokens: 12,
    contextWindow: 64000,
    updatedAt: '2026-06-24T10:00:00.000Z',
    source: 'provider',
    scope: 'run',
  });
  assert.equal(isTokenUsageSnapshot(usage), true);

  assert.equal(parseTokenUsageSnapshot({
    inputTokens: 20,
    outputTokens: 10,
    totalTokens: 30,
    scope: 'session',
  })?.scope, 'session');
});

test('parseTokenUsageSnapshot rejects incomplete token usage snapshots', () => {
  assert.equal(parseTokenUsageSnapshot({
    inputTokens: 10,
    outputTokens: 5,
  }), null);
  assert.equal(isTokenUsageSnapshot({
    inputTokens: 10,
    outputTokens: 5,
  }), false);
});

test('readMessageTokenUsage reads AIMessage usage metadata', () => {
  const message = new AIMessage({
    content: 'ok',
    usage_metadata: {
      input_tokens: 12,
      output_tokens: 5,
      total_tokens: 17,
    },
  });

  assert.deepEqual(readMessageTokenUsage(message), {
    inputTokens: 12,
    outputTokens: 5,
    totalTokens: 17,
  });
});

test('readMessageTokenUsage reads camel-case usage metadata', () => {
  const message = {
    usageMetadata: {
      inputTokens: 12,
      outputTokens: 5,
      totalTokens: 17,
    },
  };

  assert.deepEqual(readMessageTokenUsage(message), {
    inputTokens: 12,
    outputTokens: 5,
    totalTokens: 17,
  });
});

test('readMessagesTokenUsage aggregates provider usage from messages', () => {
  const messages = [
    new AIMessage({
      content: 'one',
      usage_metadata: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
      },
    }),
    new AIMessage('no usage'),
    new AIMessage({
      content: 'two',
      usage_metadata: {
        input_tokens: 3,
        output_tokens: 4,
        total_tokens: 7,
      },
    }),
  ];

  const usage = readMessagesTokenUsage(messages);
  assert.deepEqual(usage, {
    inputTokens: 13,
    outputTokens: 6,
    totalTokens: 19,
  });
  const snapshot = createTokenUsageSnapshot(usage, 64000, 13);
  assert.deepEqual(snapshot, {
    inputTokens: 13,
    outputTokens: 6,
    totalTokens: 19,
    latestInputTokens: 13,
    contextWindow: 64000,
    updatedAt: snapshot?.updatedAt,
    source: 'provider',
    scope: 'run',
  });
  assert.equal(typeof snapshot?.updatedAt, 'string');
});

test('readLatestProviderInputTokens reads the latest provider prompt footprint', () => {
  const messages = [
    new AIMessage({
      content: 'one',
      usage_metadata: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
      },
    }),
    new AIMessage({
      content: 'two',
      usage_metadata: {
        input_tokens: 30,
        output_tokens: 4,
        total_tokens: 34,
      },
    }),
  ];

  assert.equal(readLatestProviderInputTokens(messages), 30);
  assert.equal(readLatestProviderInputTokens([new AIMessage('no usage')]), null);
});

test('summarized requests contribute to session totals without inflating the current prompt', () => {
  const archived = setAgentMessageMetadata(new AIMessage({
    content: 'Old reply', usage_metadata: { input_tokens: 89_000, output_tokens: 8, total_tokens: 89_008 },
  }), { compaction: 'summarized' });
  const messages = [archived, new AIMessage('No new measurement')];
  assert.equal(readLatestProviderInputTokens(messages), null);
  assert.equal(readMessagesTokenUsage(messages)?.inputTokens, 89_000);
});

test('readLatestProviderInputTokens accepts provider usage stored in response metadata', () => {
  const messages = [
    new AIMessage({
      content: 'older reply',
      response_metadata: {
        tokenUsage: {
          promptTokens: 25,
          completionTokens: 5,
          totalTokens: 30,
        },
      },
    }),
    new AIMessage({
      content: 'latest reply',
      response_metadata: {
        usage: {
          prompt_tokens: 900,
          completion_tokens: 30,
          total_tokens: 930,
        },
      },
    }),
  ];

  assert.equal(readLatestProviderInputTokens(messages), 900);
  assert.deepEqual(readMessageTokenUsage(messages[0]), {
    inputTokens: 25,
    outputTokens: 5,
    totalTokens: 30,
  });
});

test('checkProviderInputWatermark reports the crossed watermark with its evidence', () => {
  assert.deepEqual(checkProviderInputWatermark(900, 1000), {
    latestInputTokens: 900,
    watermarkTokens: 750,
  });
  assert.deepEqual(checkProviderInputWatermark(750, 1000), {
    latestInputTokens: 750,
    watermarkTokens: 750,
  });
  // The watermark is floored to an integer token count.
  assert.deepEqual(checkProviderInputWatermark(750, 1001), {
    latestInputTokens: 750,
    watermarkTokens: 750,
  });
  assert.equal(checkProviderInputWatermark(749, 1000), null);
  assert.equal(checkProviderInputWatermark(null, 1000), null);
  assert.equal(checkProviderInputWatermark(900, undefined), null);
  assert.equal(checkProviderInputWatermark(900, 0), null);
});

test('checkProviderInputWatermark reserves generation capacity before applying the ratio', () => {
  assert.equal(resolveProviderInputWatermarkTokens(1000, 200), 600);
  assert.deepEqual(checkProviderInputWatermark(600, 1000, 200), {
    latestInputTokens: 600,
    watermarkTokens: 600,
  });
  assert.equal(checkProviderInputWatermark(599, 1000, 200), null);
});

test('streamOrchestratorGraph streams graph chunks without injecting callbacks', async () => {
  let receivedOptions: unknown = null;
  const graph = {
    stream: async (_input: unknown, options?: unknown) => {
      receivedOptions = options;
      return (async function* () {
        yield ['values', { messages: [] }];
      })();
    },
  } as unknown as OrchestratorGraph;

  const stream = streamOrchestratorGraph(graph, {}, { configurable: { thread_id: 'thread-1' } });
  const chunks: unknown[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  assert.deepEqual(receivedOptions, { configurable: { thread_id: 'thread-1' } });
  assert.deepEqual(chunks, [
    ['values', { messages: [] }],
  ]);
});


test('Capability usage contributes to totals without becoming the Root context watermark', () => {
  const supervisor = new AIMessage({ content: '', usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } });
  const result = new ToolMessage({ content: 'Delivery', tool_call_id: 'delegate', additional_kwargs: {
    pinpawo: { capabilityTokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
  } });
  assert.deepEqual(readMessagesTokenUsage([supervisor, result]), { inputTokens: 110, outputTokens: 22, totalTokens: 132 });
  assert.equal(readLatestProviderInputTokens([supervisor, result]), 10);
  assert.equal(readMessageTokenUsage(result), null);
});

test('cache reads use known input denominators; writes and reasoning never add twice', () => {
  const rawAnthropic = readMessageTokenUsage({ response_metadata: { usage: {
    input_tokens: 10, cache_read_input_tokens: 70, cache_creation_input_tokens: 20, output_tokens: 5,
  } } });
  assert.deepEqual(rawAnthropic, { inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 70, cacheEligibleInputTokens: 100 });
  const normalized = readMessageTokenUsage({ usage_metadata: {
    input_tokens: 100, output_tokens: 30, total_tokens: 130,
    input_token_details: { cache_read: 60, cache_creation: 20 }, output_token_details: { reasoning: 25 },
  } });
  assert.deepEqual(normalized, { inputTokens: 100, outputTokens: 30, totalTokens: 130, cachedInputTokens: 60, cacheEligibleInputTokens: 100 });
  const mixed = readMessagesTokenUsage([
    { usage_metadata: normalized }, { usage_metadata: { input_tokens: 200, output_tokens: 10 } },
  ]);
  assert.equal(mixed?.inputTokens, 300);
  assert.equal(mixed?.cachedInputTokens, 60);
  assert.equal(mixed?.cacheEligibleInputTokens, 100);
  assert.equal(readMessageTokenUsage({ usage_metadata: { input_tokens: 100, output_tokens: 0 } })?.cachedInputTokens, undefined);
  assert.equal(readMessageTokenUsage({ usage_metadata: { total_tokens: 12 } })?.incomplete, true);
});

test('partial normalized metadata cannot hide compatible complete usage or known cache reads', () => {
  const message = { usage_metadata: { output_tokens: 5 }, response_metadata: { usage: {
    prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 50 },
  } } };
  assert.deepEqual(readMessageTokenUsage(message), { inputTokens: 100, outputTokens: 5, totalTokens: 105,
    cachedInputTokens: 50, cacheEligibleInputTokens: 100 });
  assert.equal(readLatestProviderInputTokens([message]), 100);
  assert.equal(readLatestProviderInputTokens([{ usage_metadata: { input_tokens: 100, output_tokens: 5 } },
    { usage_metadata: { output_tokens: 5 } }]), null);
  assert.equal(readLatestProviderInputTokens([{ usage_metadata: { input_tokens: 100 } }]), 100);
  assert.equal(readMessageTokenUsage({ usage_metadata: { input_tokens: 100, output_tokens: 5 }, response_metadata: {
    usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 50 } },
  } })?.cachedInputTokens, 50);
  assert.equal(readMessageTokenUsage({ usage_metadata: { inputTokens: 100, outputTokens: 5, cachedInputTokens: 60, cacheEligibleInputTokens: 40 } })?.cachedInputTokens, undefined);
});
