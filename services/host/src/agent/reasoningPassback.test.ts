import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatOpenAI } from '@langchain/openai';
import { ChatModelStream } from '@langchain/core/language_models/stream';
import type { ChatModelStreamEvent } from '@langchain/core/language_models/event';
import { AIMessage, HumanMessage, ToolMessage, mapStoredMessagesToChatMessages, type BaseMessage } from '@langchain/core/messages';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { readMessageTokenUsage } from '../../../../packages/pet-agent/src/agent/tokenUsage';
import { buildModel } from './agentModels';
import {
  buildCompletionsMessagesWithReasoning,
  createReasoningPassbackChatOpenAI,
  normalizeCompletionsCacheUsage,
  type ReasoningPassbackCompletions,
} from './reasoningPassback';

type RequestBody = { stream?: boolean; tools?: unknown[]; messages: Array<Record<string, unknown>> };

function fakeProvider(requests: RequestBody[], {
  separateUsageChunk = false,
  reasoningContent = 'need the weather',
  prefixEmptyReasoning = false,
  finishReason = 'tool_calls',
}: {
  separateUsageChunk?: boolean;
  reasoningContent?: string | null;
  prefixEmptyReasoning?: boolean;
  finishReason?: string | null;
} = {}): typeof fetch {
  return async (_url, init) => {
    const body: RequestBody = JSON.parse(String(init?.body));
    requests.push(body);
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 60 };
    const delta = {
      role: 'assistant', content: '', ...(reasoningContent === null ? {} : { reasoning_content: reasoningContent }),
      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{}' } }],
    };
    if (body.stream) {
      const chunk = { id: 'r1', object: 'chat.completion.chunk', created: 0, model: 'deepseek-v4-pro',
        choices: [{ index: 0, delta, finish_reason: finishReason }], usage };
      const chunks: Array<Omit<typeof chunk, 'usage'> & { usage: typeof usage | null }> = separateUsageChunk
        ? [{ ...chunk, usage: null }, { ...chunk, choices: [] }]
        : [chunk];
      if (prefixEmptyReasoning) chunks.unshift({
        ...chunk,
        choices: [{ ...chunk.choices[0]!, delta: { ...delta, reasoning_content: '', tool_calls: [] }, finish_reason: null }],
        usage: null,
      });
      return new Response(`${chunks.map(part => `data: ${JSON.stringify(part)}\n\n`).join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    const { tool_calls, ...message } = delta;
    return Response.json({
      id: 'r1', object: 'chat.completion', created: 0, model: 'deepseek-v4-pro', usage,
      choices: [{ index: 0, message: { ...message, tool_calls: tool_calls.map(({ index: _i, ...call }) => call) },
        finish_reason: finishReason }],
    });
  };
}

test('assistant reasoning is sent back from additional_kwargs and reasoning blocks', () => {
  const messages: BaseMessage[] = [
    new HumanMessage('hi'),
    new AIMessage({ content: '', additional_kwargs: { reasoning_content: 'kwargs reasoning' },
      tool_calls: [{ id: 'a', name: 'weather', args: {} }] }),
    new ToolMessage({ content: 'sunny', tool_call_id: 'a' }),
    new AIMessage({ content: [{ type: 'reasoning', reasoning: 'block ' }, { type: 'reasoning', reasoning: 'reasoning' }],
      tool_calls: [{ id: 'b', name: 'weather', args: {} }] }),
    new ToolMessage({ content: 'rainy', tool_call_id: 'b' }),
    new AIMessage('no reasoning'),
  ];
  const params = buildCompletionsMessagesWithReasoning(messages, 'deepseek-v4-pro');
  assert.equal(params.length, messages.length);
  assert.deepEqual(params.filter(param => param.role === 'assistant')
    .map(param => (param as { reasoning_content?: string }).reasoning_content),
  ['kwargs reasoning', 'block reasoning', undefined]);
  const original = params.map((param, index) => ({ ...param, vendor_extension: index }));
  const patched = buildCompletionsMessagesWithReasoning(messages, 'deepseek-v4-pro', { originalMessages: original });
  assert.deepEqual(patched.map(param => (param as { vendor_extension?: number }).vendor_extension), [0, 1, 2, 3, 4, 5]);
});

test('only the synthetic budget call gets empty reasoning on the DeepSeek wire', async () => {
  const budget = new AIMessage({
    content: '',
    additional_kwargs: { pinpawo: { synthetic: true, runtimeNotice: 'subagent_budget' } },
    tool_calls: [{ id: 'budget', name: 'runtime_budget_status', args: {} }],
  });
  const missing = new AIMessage('model output with no reasoning');
  const handoff = new ToolMessage({ content: 'deliver now', tool_call_id: 'budget' });
  const history = [new HumanMessage('work'), missing, budget, handoff];
  for (const [model, expected] of [
    ['deepseek-v4.1-flash', ''],
    ['gpt-4.1', undefined],
  ] as const) {
    for (const mode of ['invoke', 'stream', 'v3'] as const) {
      const bodies: RequestBody[] = [];
      const act = buildModel({ apiKey: 'test-key', baseUrl: 'https://provider.example.test/v1', model }, { streaming: false });
      (act as unknown as { completions: ReasoningPassbackCompletions }).completions.clientConfig.fetch = fakeProvider(bodies);
      const bound = (act as ChatOpenAI).bindTools([{ type: 'function', function: {
        name: 'runtime_budget_status', description: 'Budget fixture', parameters: { type: 'object', properties: {} },
      } }]);
      if (mode === 'stream') {
        for await (const _ of await bound.stream(history)) { /* drain stream */ }
      } else if (mode === 'v3') {
        await new ChatModelStream(bound.streamEvents(history, { version: 'v3' } as never) as unknown as AsyncIterable<ChatModelStreamEvent>)
          .output;
      } else {
        await bound.invoke(history);
      }
      const messages = bodies[0]!.messages;
      assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'assistant', 'tool']);
      assert.equal(messages[1]!.reasoning_content, undefined);
      assert.equal(messages[2]!.reasoning_content, expected);
      assert.equal(messages[3]!.tool_call_id, 'budget');
    }
  }
  assert.equal(budget.additional_kwargs.reasoning_content, undefined);
});

for (const mode of ['invoke', 'stream', 'v3'] as const) {
  test(`model-supplied empty reasoning remains distinct from an omitted field (${mode})`, async () => {
    for (const reasoningContent of ['', null, 'actual reasoning'] as const) {
      const requests: RequestBody[] = [];
      const model = buildModel({ apiKey: 'test-key', baseUrl: 'https://provider.example.test/v1',
        model: 'deepseek-v4.1-flash', maxRetries: 0 }, { streaming: false }) as ChatOpenAI;
      (model as unknown as { completions: ReasoningPassbackCompletions }).completions.clientConfig.fetch = fakeProvider(requests, {
        reasoningContent, prefixEmptyReasoning: reasoningContent === 'actual reasoning',
      });
      const bound = model.bindTools([{ type: 'function', function: {
        name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: {} },
      } }]);
      const input: BaseMessage[] = [new HumanMessage('weather?')];
      const run = async () => {
        if (mode === 'stream') {
          let merged;
          for await (const chunk of await bound.stream(input)) merged = merged ? merged.concat(chunk) : chunk;
          return new AIMessage({ ...merged! });
        }
        if (mode === 'v3') return new ChatModelStream(bound.streamEvents(input, { version: 'v3' } as never) as unknown as AsyncIterable<ChatModelStreamEvent>).output;
        return bound.invoke(input);
      };
      const first = await run();
      const [restored] = mapStoredMessagesToChatMessages(JSON.parse(JSON.stringify([first.toDict()])));
      input.push(restored!, new ToolMessage({ content: 'sunny', tool_call_id: 'call_1' }));
      await run();
      const sent = requests[1]!.messages.find(message => message.role === 'assistant')!;
      assert.equal(Object.hasOwn(sent, 'reasoning_content'), reasoningContent !== null);
      assert.equal(sent.reasoning_content, reasoningContent ?? undefined);
      assert.equal(first.contentBlocks.some(block => block.type === 'reasoning'), mode === 'v3' && reasoningContent === 'actual reasoning');
    }
  });
}

test('an ordinary request without reasoning uses the same wire body as the official adapter', async () => {
  const bodies: RequestBody[] = [];
  const baseUrl = 'https://provider.example.test/v1';
  const official = new ChatOpenAI({ apiKey: 'test-key', model: 'deepseek-v4-pro', maxRetries: 0,
    configuration: { baseURL: baseUrl, fetch: fakeProvider(bodies) } });
  const patched = buildModel({ apiKey: 'test-key', baseUrl, model: 'deepseek-v4-pro', maxRetries: 0 }, { streaming: false });
  (patched as unknown as { completions: ReasoningPassbackCompletions }).completions.clientConfig.fetch = fakeProvider(bodies);
  await official.invoke([new HumanMessage('hello')]);
  await patched.invoke([new HumanMessage('hello')]);
  assert.deepEqual(bodies[0], bodies[1]);
});

for (const mode of ['invoke', 'stream', 'v3'] as const) {
  for (const patched of [false, true]) {
    test(`tool history and combined choices/usage with ${patched ? 'patch' : 'official adapter'} (${mode})`, async () => {
      const requests: RequestBody[] = [];
      const baseUrl = 'https://provider.example.test/v1';
      const act = patched
        ? buildModel({ apiKey: 'test-key', baseUrl, model: 'deepseek-v4-pro', maxRetries: 0 }, { streaming: false })
        : new ChatOpenAI({ apiKey: 'test-key', model: 'deepseek-v4-pro', maxRetries: 0,
          configuration: { baseURL: baseUrl, fetch: fakeProvider(requests) } });
      const completions = (act as unknown as { completions: ReasoningPassbackCompletions }).completions;
      completions.clientConfig.fetch = fakeProvider(requests);
      const bound = (act as ChatOpenAI).bindTools([{ type: 'function', function: {
        name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: {} },
      } }]);
      const history: BaseMessage[] = [new HumanMessage('weather?')];
      const run = async () => mode === 'stream'
        ? await (async () => {
          let merged;
          for await (const chunk of await bound.stream(history)) merged = merged ? merged.concat(chunk) : chunk;
          return new AIMessage({ ...merged! });
        })()
        : mode === 'v3'
          ? await new ChatModelStream(bound.streamEvents(history, { version: 'v3' } as never) as unknown as AsyncIterable<ChatModelStreamEvent>)
          : await bound.invoke(history);
      const first = await run();
      assert.equal(first.tool_calls?.length, 1);
      assert.equal(readMessageTokenUsage(first)?.cachedInputTokens, patched || mode !== 'stream' ? 60 : undefined);
      assert.equal(readMessageTokenUsage(first)?.totalTokens, 120);
      if (!patched && mode === 'stream') {
        assert.deepEqual(first.response_metadata.usage, {
          prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, prompt_cache_hit_tokens: 120,
        });
        assert.equal(first.usage_metadata?.input_tokens, 100);
        assert.equal(first.usage_metadata?.total_tokens, 120);
        assert.equal(first.usage_metadata?.input_token_details?.cache_read, undefined);
      }
      history.push(first, new ToolMessage({ content: 'sunny', tool_call_id: 'call_1' }));
      await run();
      assert.equal(requests.length, 2);
      assert.equal(requests[0]!.tools?.length, 1);
      assert.equal(requests[1]!.tools?.length, 1);
      assert.deepEqual(requests[1]!.messages.filter(message => message.role === 'assistant')
        .map(message => message.reasoning_content), [patched ? 'need the weather' : undefined]);
    });
  }
}

test('graph message streaming preserves the provider finish reason through a trailing usage chunk', async () => {
  for (const finishReason of ['stop', 'length', 'tool_calls', null]) {
    const requests: RequestBody[] = [];
    const model = createReasoningPassbackChatOpenAI({
      apiKey: 'test-key', model: 'deepseek-v4-pro', maxRetries: 0, streaming: true,
      configuration: {
        baseURL: 'https://provider.example.test/v1',
        fetch: fakeProvider(requests, { finishReason, separateUsageChunk: true }),
      },
    }).bindTools([{ type: 'function', function: {
      name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: {} },
    } }]);
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('model', async (state, config) => {
        const reply = await model.invoke(state.messages, config);
        assert.equal(reply.response_metadata.finish_reason, finishReason ?? undefined);
        assert.equal(reply.usage_metadata?.total_tokens, 120);
        return { messages: [reply] };
      })
      .addEdge(START, 'model')
      .addEdge('model', END)
      .compile();
    const stream = await graph.stream({ messages: [new HumanMessage('weather?')] }, { streamMode: 'messages' });
    for await (const _ of stream) { /* drain stream */ }
    assert.deepEqual(requests.map(request => request.stream), [true]);
  }
});

test('official legacy stream retains cache hits from a separate terminal usage chunk', async () => {
  const requests: RequestBody[] = [];
  const official = new ChatOpenAI({
    apiKey: 'test-key', model: 'deepseek-v4-pro', maxRetries: 0,
    configuration: { baseURL: 'https://provider.example.test/v1', fetch: fakeProvider(requests, { separateUsageChunk: true }) },
  });
  let merged;
  for await (const chunk of await official.stream('hello')) merged = merged ? merged.concat(chunk) : chunk;
  assert.ok(merged);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.stream, true);
  assert.deepEqual(merged.response_metadata.usage, {
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 60,
  });
  assert.deepEqual(readMessageTokenUsage(merged), {
    inputTokens: 100, outputTokens: 20, totalTokens: 120,
    cachedInputTokens: 60, cacheEligibleInputTokens: 100,
  });
});

test('DeepSeek cache hits survive the OpenAI adapter boundary without inventing unknown zeros', () => {
  assert.deepEqual(normalizeCompletionsCacheUsage({ usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 60 } }), {
    usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 60, prompt_tokens_details: { cached_tokens: 60 } },
  });
  const unknown = { usage: { prompt_tokens: 100 } };
  assert.equal(normalizeCompletionsCacheUsage(unknown), unknown);
  const standard = { usage: { prompt_cache_hit_tokens: 60, prompt_tokens_details: { cached_tokens: 0 } } };
  assert.equal(normalizeCompletionsCacheUsage(standard), standard);
  const invalid = { usage: { prompt_cache_hit_tokens: -1 } };
  assert.equal(normalizeCompletionsCacheUsage(invalid), invalid);
});
