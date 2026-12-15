import assert from 'node:assert/strict';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { toJsonSchema, Validator } from '@langchain/core/utils/json_schema';
import { buildModel } from 'pinpawo/host-runtime';
import test from 'node:test';
import { bindPetHeadChannel, createPetHead, isHeadAddressed, type HeadMessage, type PetHeadChannel } from './petHead';
import { createHeadModel, createHeadRouteTools } from './petHeadModel';
import type { StudioModelEndpoint } from '../studioContract';
import type { StudioPetRegistration } from '../types';
import type { StudioEvent, StudioEventHandler, StudioEventSubscriptionFilter } from '../studioContract';

const emptyExecution = () => ({ queued: [], recent: [] });
const relevant = async () => route(true);
const noDispatchDecision = async (): Promise<never> => assert.fail('unexpected Dispatch decision');
const pet = (petId: string, channelId = 'team'): StudioPetRegistration => ({
  petId, channelId, definitionId: 'assistant', name: petId, createdAt: '2026-01-01T00:00:00Z',
});
const message = (id: string, overrides: Partial<HeadMessage> = {}): HeadMessage => ({
  sequence: Number(id) || 1, messageId: id, channelId: 'team',
  author: { kind: 'human', id: 'owner' }, occurredAt: '2026-01-01T00:00:00Z',
  body: `message ${id}`, mentions: [], ...overrides,
});
function bus() {
  const handlers = new Set<{ channelId: string; handle: (message: HeadMessage) => Promise<void> }>();
  return {
    subscribe: (channelId: string, handle: (message: HeadMessage) => Promise<void>) => {
      const entry = { channelId, handle };
      handlers.add(entry);
      return () => { handlers.delete(entry); };
    },
    publish: async (value: HeadMessage) => {
      await Promise.all([...handlers].filter(item => item.channelId === value.channelId).map(item => item.handle(value)));
    },
  };
}
/** Exercise the same ownership contract as an active instance: abort and unsubscribe together. */
function activate(
  options: Omit<Parameters<typeof createPetHead>[0], 'channel' | 'readExecution'> & { channel: Omit<PetHeadChannel, 'subscribe'> },
  events: ReturnType<typeof bus>,
) {
  const channel: PetHeadChannel = {
    ...options.channel,
    subscribe: handler => events.subscribe(options.pet.channelId, handler),
  };
  const controller = new AbortController();
  const handle = createPetHead({ ...options, readExecution: emptyExecution, channel });
  const unsubscribe = channel.subscribe(value => handle(value, controller.signal));
  return () => { controller.abort(); unsubscribe(); };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('the bound Channel exposes only its committed live messages and forwards operations with its owner id', async () => {
  let handler: StudioEventHandler | undefined;
  let filter: StudioEventSubscriptionFilter | undefined;
  const calls: unknown[][] = [];
  const channel = bindPetHeadChannel('team', {
    readContext: async (...args) => { calls.push(['read', ...args]); return { messages: [] }; },
    reply: async (...args) => { calls.push(['reply', ...args]); },
    dispatch: async (...args) => { calls.push(['dispatch', ...args]); },
  }, (listener, scope) => { handler = listener; filter = scope; return () => { handler = undefined; }; });
  const seen: HeadMessage[] = [];
  const unsubscribe = channel.subscribe(async value => { seen.push(value); });
  assert.deepEqual(filter, { source: 'channel', topic: 'team' });
  const wrap = (payload: unknown): StudioEvent => ({ eventId: '1', type: 'channel.message.created', source: 'channel', topic: 'team', occurredAt: '2026-01-01T00:00:00Z', payload });
  const current = message('2');
  await handler?.({ ...wrap(current), source: 'other' });
  await handler?.({ ...wrap(current), type: 'channel.updated' });
  await handler?.({ ...wrap(current), topic: 'other' });
  await handler?.({ ...wrap(current), topic: undefined });
  await handler?.(wrap(message('3', { channelId: 'other' })));
  await handler?.(wrap({ bad: true }));
  await handler?.(wrap(current));
  assert.deepEqual(seen, [current]);
  await channel.readContext('a', 3, '1');
  const signal = new AbortController().signal;
  await channel.reply('a', '2', 'yes', signal);
  await channel.dispatch('a', current.messageId, signal);
  assert.deepEqual(calls, [
    ['read', 'team', 'a', 3, '1'],
    ['reply', 'team', 'a', '2', 'yes', signal, undefined],
    ['dispatch', 'team', 'a', current.messageId, signal],
  ]);
  unsubscribe();
  assert.equal(handler, undefined);
});

test('only live messages in the owned Channel reach each Head; reactivation never replays missed events', async () => {
  const events = bus();
  const seen: Array<{ petId: string; message: unknown }> = [];
  const channel = {
    readContext: async () => ({ messages: [] }),
    reply: async () => { throw new Error('unexpected reply'); },
    dispatch: async () => { throw new Error('unexpected dispatch'); },
  };
  const make = (petId: string, channelId = 'team') => activate({
    pet: pet(petId, channelId), channel,
    chooseResponse: noDispatchDecision,
    chooseRoute: async input => { seen.push({ petId: input.pet.petId, message: input.message }); return route(false); },
  }, events);
  await events.publish(message('1')); // no instances are subscribed
  const a = make('a');
  const b = make('b');
  const other = make('c', 'other');
  const live = message('2', { replyTo: '1', deliverables: [{ uri: 'https://example.test/report' }] });
  await events.publish(live);
  assert.deepEqual(seen, [{ petId: 'a', message: live }, { petId: 'b', message: live }]);
  a(); b(); other();
  await events.publish(message('3'));
  const resumed = make('a');
  await events.publish(message('4'));
  assert.deepEqual(seen.map(item => [item.petId, (item.message as { messageId: string }).messageId]), [['a', '2'], ['b', '2'], ['a', '4']]);
  resumed();
});

test('a Head ignores its own messages, other Channels and automated Head reminders', async () => {
  const events = bus();
  const seen: unknown[] = [];
  const unsubscribe = activate({ pet: pet('a'),
    channel: { readContext: async () => ({ messages: [] }), reply: async () => {}, dispatch: async () => {} },
    chooseResponse: noDispatchDecision,
    chooseRoute: async input => { seen.push(input.message); return route(false); },
  }, events);
  await events.publish(message('1', { author: { kind: 'pet', id: 'a' } }));
  await events.publish(message('2', { channelId: 'other' }));
  await events.publish(message('3', { author: { kind: 'pet', id: 'peer' }, replyTo: '4',
    externalRef: 'head-reply:4:review:wait-1', mentions: [{ participantId: 'pet:a' }] }));
  assert.deepEqual(seen, []);
  unsubscribe();
});

test('the Dispatch decision can choose publication and dispatch independently with exact attribution', async () => {
  for (const submit of [false, true]) for (const reply of [null, 'Acknowledged']) {
    const calls: unknown[][] = [];
    const source = message('1', { author: { kind: 'pet', id: 'peer' }, replyTo: 'older' });
    const signal = new AbortController().signal;
    const handler = createPetHead({ readExecution: emptyExecution, pet: pet('a'),
      channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        reply: async (...args) => { calls.push(['reply', ...args]); }, dispatch: async (...args) => { calls.push(['dispatch', ...args]); } },
      chooseRoute: relevant, chooseResponse: async () => response(submit, reply),
    });
    await handler(source, signal);
    assert.equal(calls.filter(call => call[0] === 'reply').length, reply ? 1 : 0);
    assert.equal(calls.filter(call => call[0] === 'dispatch').length, submit ? 1 : 0);
    if (reply) {
      assert.deepEqual(calls.at(-1)!.slice(0, 4), ['reply', 'a', '1', reply]);
      assert.deepEqual(calls.at(-1)![5], { preventPetMentions: true });
    }
    if (submit) assert.deepEqual(calls[0]!.slice(0, 3), ['dispatch', 'a', source.messageId]);
  }
});

test('only the Head decision on human work requests replacement, independent of mentions, replies and active work', async () => {
  const submitted: Array<[string, boolean]> = [];
  const decisions = [false, true, true];
  const handle = createPetHead({ pet: pet('a'), readExecution: emptyExecution, chooseRoute: relevant,
    chooseResponse: async () => tool({ replacePending: decisions.shift() }, submitName),
    channel: {
      subscribe: () => () => {}, readBoundSessionId: async () => 'bound',
      readContext: async () => ({ messages: [], members: [{ kind: 'pet', id: 'a', participantId: 'pet:a' }] }),
      dispatch: async (_, id, _signal, session, priority) => {
        assert.equal(session, 'bound');
        submitted.push([id, priority === true]);
      },
      reply: async () => assert.fail('unexpected reply'),
      stop: async () => assert.fail('priority cannot stop work'),
    },
  });
  const signal = new AbortController().signal;
  const body = '核对这份记录。';
  await handle(message('2', { body, mentions: [{ participantId: 'pet:a' }], replyTo: '1' }), signal);
  await handle(message('3', { body }), signal);
  await handle(message('4', { body, author: { kind: 'pet', id: 'peer' } }), signal);
  assert.deepEqual(submitted, [['2', false], ['3', true], ['4', false]]);
});

test('publication and admission failures are independent and do not leak provider errors', async () => {
  for (const fail of ['reply', 'dispatch', 'both']) {
    const calls: string[] = [];
    const handler = createPetHead({ readExecution: emptyExecution, pet: pet('a'),
      channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        reply: async () => { calls.push('reply'); if (fail !== 'dispatch') throw new Error('private reply detail'); },
        dispatch: async () => { calls.push('dispatch'); if (fail !== 'reply') throw new Error('private dispatch detail'); } },
      chooseRoute: relevant,
      chooseResponse: async () => response(true, 'I can look into this.'),
    });
    await assert.rejects(handler(message('1'), new AbortController().signal), error => {
      assert.equal((error as Error).message, 'Pet Head processing failed: ' + (fail === 'both' ? 'reply, dispatch' : fail) + '.'); return true;
    });
    assert.deepEqual(calls, ['dispatch', 'reply']);
  }
});

test('deactivation cancels an in-flight decision and never publishes or dispatches late', async () => {
  const controller = new AbortController();
  const started = deferred<void>();
  const pending = deferred<AIMessage>();
  const effects: string[] = [];
  const handler = createPetHead({ readExecution: emptyExecution, pet: pet('a'),
    channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
      reply: async () => { effects.push('reply'); }, dispatch: async () => { effects.push('dispatch'); } },
    chooseResponse: noDispatchDecision,
    chooseRoute: async () => { started.resolve(); return pending.promise; },
  });
  const run = handler(message('1'), controller.signal);
  await started.promise; controller.abort();
  pending.resolve(route(true));
  await run;
  assert.deepEqual(effects, []);
});

test('cancellation while context is loading never starts a decision', async () => {
  const events = bus();
  const started = deferred<void>();
  const context = deferred<{ messages: [] }>();
  let decisions = 0;
  const unsubscribe = activate({ pet: pet('a'),
    channel: { readContext: async () => { started.resolve(); return context.promise; }, reply: async () => {}, dispatch: async () => {} },
    chooseResponse: noDispatchDecision,
    chooseRoute: async () => { decisions++; return route(false); },
  }, events);
  const pending = events.publish(message('1'));
  await started.promise;
  unsubscribe();
  context.resolve({ messages: [] });
  await pending;
  assert.equal(decisions, 0);
});

const decisionInput = { pet: pet('a'), message: message('1'), context: { messages: [] } };
test('Head prompt keeps its prefix stable and sends ten prior public messages plus any older target once', async () => {
  const current = message('20', { replyTo: '2', body: 'Inspect the note.', mentions: [{ participantId: 'pet:a' }, { participantId: 'pet:b' }] });
  const history = Array.from({ length: 15 }, (_, i) => message(String(i + 1), {
    mentions: [{ participantId: 'pet:b' }], externalRef: 'private-reference',
  }));
  const context = {
    channel: { title: 'Review', description: 'Evidence only', prompt: 'Check the sources', workdir: '/private/location' },
    messages: [current, message('21'), message('19', { channelId: 'foreign' }), ...history, history[14]!],
    members: [
      { kind: 'pet' as const, id: 'a', participantId: 'pet:a', label: 'A' },
      { kind: 'pet' as const, id: 'b', participantId: 'pet:b', label: 'B' },
      { kind: 'pet' as const, id: 'c', participantId: 'pet:c', label: 'C' },
    ],
    referencedMessage: history[1],
    queuedDispatches: 99,
  };
  const mock = mockEndpoint([route(true), route(false)]);
  const model = createHeadModel(() => mock.endpoint);
  const signal = new AbortController().signal;
  const base = { pet: pet('a'), description: 'Reviewer', message: current, context, addressed: true };
  await model.chooseRoute(base, signal, routeTools);
  await model.chooseRoute({ ...base, message: { ...current, replyTo: '15' },
    context: { ...context, referencedMessage: history[14] }, addressed: false }, signal, routeTools);
  const [system, [, wire]] = mock.calls[0]!.messages as Array<[string, string]>;
  const inWindow = mock.calls[1]!.messages as Array<[string, string]>;
  assert.deepEqual(system, inWindow[0], 'a mention and different reference cannot change the system/cache prefix');
  const projection = JSON.parse(wire!);
  assert.deepEqual(Object.keys(projection), ['pet', 'context', 'message', 'addressed']);
  assert.deepEqual(projection.context.channel, { title: 'Review', description: 'Evidence only', prompt: 'Check the sources' });
  assert.deepEqual(projection.context.messages.map((item: { messageId: string }) => item.messageId), ['6','7','8','9','10','11','12','13','14','15']);
  assert.deepEqual(projection.context.referencedMessage, { messageId: '2', sequence: 2, author: current.author, body: 'message 2' });
  assert.ok(projection.context.messages.every((item: object) => !['mentions', 'externalRef', 'channelId'].some(key => Object.hasOwn(item, key))));
  assert.equal(Object.hasOwn(projection.context, 'members'), false);
  assert.equal(Object.hasOwn(projection.context, 'queuedDispatches'), false);
  assert.deepEqual(projection.message, {
    channelId: 'team', messageId: '20', sequence: 20, author: current.author, body: current.body, replyTo: '2',
    mentions: [
      { participantId: 'pet:a', kind: 'pet', id: 'a', label: 'A' },
      { participantId: 'pet:b', kind: 'pet', id: 'b', label: 'B' },
    ],
  });
  assert.equal(projection.addressed, true);
  assert.equal(JSON.parse(inWindow[1]![1]).context.referencedMessage, undefined);
  assert.equal(JSON.parse(inWindow[1]![1]).addressed, false);
});
const relevanceName = 'pet_head_handle_message';
const ignoreName = 'pet_head_ignore';
const respondName = 'pet_head_respond';
const submitName = 'pet_head_submit_work';
const route = (relevant: boolean) => tool({}, relevant ? relevanceName : ignoreName);
const response = (submit: boolean, reply: string | null = null) => new AIMessage({ content: '', tool_calls: [
  ...(submit ? [{ name: submitName, args: {}, id: 'submit' }] : []),
  ...(reply || !submit ? [{ name: respondName, args: { reply }, id: 'reply' }] : []),
] });
const tool = (args: Record<string, unknown>, name = relevanceName) => new AIMessage({ content: '', tool_calls: [{ name, args, id: 'head-call' }] });

function mockEndpoint(outputs: unknown[], method?: StudioModelEndpoint['structuredOutputMethod']) {
  const calls: Array<{ mode: string; messages: unknown; signal: unknown }> = [];
  let binding: unknown;
  const schemas = new Map<string, unknown>();
  let factory: unknown;
  let factoryCalls = 0;
  const invoke = (mode: string) => async (messages: unknown, config: { signal: AbortSignal }) => {
    calls.push({ mode, messages, signal: config.signal });
    const value = outputs.shift();
    if (value instanceof Error) throw value;
    if (typeof value === 'function') return value();
    return value;
  };
  const endpoint = { profileId: 'test', baseUrl: 'https://example.test', apiKey: 'secret', model: 'test', structuredOutputMethod: method,
    createChatModel: (options: unknown) => { factory = options; factoryCalls++; return {
      bindTools: (tools: { name: string; schema: Parameters<typeof toJsonSchema>[0] }[], options: unknown) => {
        for (const tool of tools) schemas.set(tool.name, toJsonSchema(tool.schema));
        binding = { names: tools.map(tool => tool.name), options };
        return { invoke: invoke('bound') };
      },
      invoke: invoke('unbound'),
    }; } };
  return { endpoint: endpoint as unknown as StudioModelEndpoint, calls, schemas, binding: () => binding,
    factory: () => factory, factoryCalls: () => factoryCalls };
}

const routeTools = createHeadRouteTools(() => assert.fail('model must not run tools'));
const readSessionName = 'pet_head_read_session';
const contracts = [
  { name: submitName, invoke: 'chooseResponse', value: { replacePending: true, excerpts: ['Review this.'] },
    invalid: [{ priority: true }, { replacePending: 'interrupt' }, { reply: null }, { excerpts: [] }, { excerpts: [''] }] },
  { name: respondName, invoke: 'chooseResponse', value: { reply: 'Acknowledged' },
    invalid: [{}, { reply: 42 }, { reply: null, shouldDispatch: true }, { reply: null, replacePending: true }, { reply: null, excerpts: ['a'] }] },
] as const;

test('response binds function calling regardless of preset', async () => {
  for (const contract of contracts) for (const method of [undefined, 'functionCalling', 'jsonMode', 'jsonSchema'] as const) {
    const mock = mockEndpoint([tool(contract.value, contract.name)], method);
    const signal = new AbortController().signal;
    const model = createHeadModel(() => mock.endpoint);
    assert.deepEqual((await model[contract.invoke](decisionInput, signal)).tool_calls?.[0]?.args, contract.value);
    assert.deepEqual(mock.factory(), { maxRetries: 0, preferDeterministic: true, streaming: false });
    assert.deepEqual(mock.binding(), { names: [submitName, respondName], options: { tool_choice: 'auto' } });
    assert.deepEqual(mock.calls.map(call => call.mode), ['bound']);
    assert.equal(mock.calls[0]!.signal, signal);
    const schema = mock.schemas.get(contract.name) as Exclude<ConstructorParameters<typeof Validator>[0], boolean>;
    assert.deepEqual(Object.keys(schema.properties ?? {}), Object.keys(contract.value));
    assert.equal(schema.additionalProperties, false);
    const validator = new Validator(schema, '7');
    assert.equal(validator.validate(contract.value).valid, true);
    for (const value of contract.invalid) assert.equal(validator.validate(value).valid, false);
  }
});

test('normal text-only or empty output ignores the message in either stage', async () => {
  for (const addressed of [false, true]) {
    for (const body of ['', JSON.stringify({ reply: 'Do not parse me' })]) {
      const mock = mockEndpoint([new AIMessage({ content: body, response_metadata: { finish_reason: 'stop' } })]);
      const model = createHeadModel(() => mock.endpoint);
      const events: string[] = [];
      const head = createPetHead({ pet: pet('a'), readExecution: emptyExecution,
        chooseRoute: model.chooseRoute, chooseResponse: model.chooseResponse,
        onDiagnostic: event => events.push(event.outcome),
        channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [], members: [
          { kind: 'pet', id: 'a', participantId: 'pet:a' },
        ] }),
          dispatch: async () => assert.fail('ignore must not dispatch'),
          reply: async () => assert.fail('ignore must not reply'),
        } });
      await head(message('2', addressed ? { mentions: [{ participantId: 'pet:a' }] } : {}), new AbortController().signal);
      assert.deepEqual(mock.calls.map(call => call.mode), ['bound']);
      assert.deepEqual(events, addressed ? [] : ['unrelated']);
    }
  }
});

test('failure at either model stage publishes a safe error for the originating message without admission', async () => {
  for (const [outputs, expectedCalls] of [
    [[tool({ unexpected: true })], 1],
    [[new AIMessage({content:'', tool_calls:[{ name: relevanceName, args: {} }, { name: ignoreName, args: {} }]})], 1],
    [[route(true), tool({ timing: 'interrupt' }, submitName)], 2],
    [[route(true), tool({}, respondName)], 2],
    [[route(true), tool({}, 'wrong_tool')], 2],
    [[route(true), new AIMessage({ content: '', tool_calls: [
      { name: submitName, args: {} }, { name: readSessionName, args: {} },
    ] })], 2],
    [[route(true), new AIMessage({ content: '',
      tool_calls: [{ name: submitName, args: {}, id: 'valid' }],
      invalid_tool_calls: [{ name: 'pet_head_read_session', args: '{', id: 'invalid' }],
    })], 2],
    [[route(true), new AIMessage({ content: '', invalid_tool_calls: [{ name: submitName, args: '{', id: 'invalid' }] })], 2],
    [[route(true), tool({ reply: 42 }, respondName)], 2],
    ...([{ finish_reason: 'length' }, { finish_reason: 'content_filter' },
      { stop_reason: 'max_tokens' }, { stop_reason: 'refusal' }].map(response_metadata => [
      [route(true), new AIMessage({ content: '', response_metadata,
        tool_calls: [{ name: submitName, args: {}, id: 'partial' }] })], 2,
    ] as const)),
  ] as const) {
    const mock = mockEndpoint([...outputs]);
    const notices: Array<{ petId: string; sourceId: string; body: string }> = [];
    const model = createHeadModel(() => mock.endpoint);
    const handle = createPetHead({ readExecution: emptyExecution, pet: pet('a'),
      channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        reply: async (petId, sourceId, body) => { notices.push({ petId, sourceId, body }); },
        dispatch: async () => assert.fail('invalid output cannot admit work'),
      },
      chooseRoute: model.chooseRoute, chooseResponse: model.chooseResponse,
    });
    await assert.rejects(handle(message('2'), new AbortController().signal), /Invalid Pet Head/);
    assert.equal(mock.calls.length, expectedCalls);
    assert.deepEqual(notices, [{ petId: 'a', sourceId: '2', body: '这条消息处理失败，未提交执行。' }]);
  }
});

test('relevance routes through the ToolNode and reports errors without exposing raw data', async () => {
  const mock = mockEndpoint([route(false), route(true),
    new AIMessage({ content: '', response_metadata: { finish_reason: 'length' } }),
    new AIMessage({ content: '', response_metadata: { finish_reason: 'content_filter' } }),
    tool({ unexpected: true }), new Error('private provider payload')]);
  const events: unknown[] = [];
  const model = createHeadModel(() => mock.endpoint);
  const head = createPetHead({ pet: pet('a'), readExecution: emptyExecution, chooseRoute: model.chooseRoute,
    chooseResponse: async () => response(false),
    onDiagnostic: event => events.push(event),
    channel: { subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
      reply: async () => {}, dispatch: async () => assert.fail('unexpected dispatch') } });
  const signal = new AbortController().signal;
  await head(message('1'), signal);
  await head(message('1'), signal);
  for (let i = 0; i < 4; i++) await assert.rejects(head(message('1'), signal), error => {
    assert.doesNotMatch(String(error), /private provider payload|Unexpected/);
    return true;
  });
  assert.deepEqual(events, [
    { outcome: 'unrelated' }, { outcome: 'related' }, { outcome: 'error', code: 'truncated' },
    { outcome: 'error', code: 'refusal' }, { outcome: 'error', code: 'malformed' }, { outcome: 'error', code: 'provider_error' },
  ].map(outcome => ({ petId: 'a', channelId: 'team', messageId: '1', attempts: 1, ...outcome })));
  assert.equal(mock.calls.length, 6);
  assert.deepEqual(mock.binding(), { names: [ignoreName, relevanceName], options: { tool_choice: 'auto' } });
});

test('abort before or during relevance provider work prevents selection', async () => {
  for (const before of [true, false]) {
    const controller = new AbortController();
    const mock = mockEndpoint([() => { controller.abort(); return route(true); }]);
    if (before) controller.abort();
    const model = createHeadModel(() => mock.endpoint);
    await assert.rejects(model.chooseRoute(decisionInput, controller.signal, routeTools));
    assert.equal(mock.calls.length, before ? 0 : 1);
  }
});

function nativeEndpoint(protocol: NonNullable<StudioModelEndpoint['protocol']>, model: string, method?: StudioModelEndpoint['structuredOutputMethod'],
  baseUrl = protocol === 'anthropic-compatible' ? 'https://api.anthropic.test'
    : model.startsWith('deepseek-') ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1'): StudioModelEndpoint {
  const endpoint = { profileId: 'fixture', protocol, model, baseUrl, apiKey: 'fixture-only', structuredOutputMethod: method };
  return { ...endpoint, createChatModel: options => buildModel({ ...endpoint, maxOutputTokens: options.maxOutputTokens ?? 4096, maxRetries: options.maxRetries, timeoutMs: 2_000 },
    { streaming: options.streaming, preferDeterministic: options.preferDeterministic }) };
}

test('A JSON-mode DeepSeek preset sends the Head action tools with strict schemas', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const { name, value } = contracts[count++]!;
    assert.equal(String(url), 'https://gateway.test/v1/chat/completions');
    assert.equal(body.response_format, undefined);
    assert.equal(Object.hasOwn(body, 'thinking'), false);
    assert.equal(body.max_completion_tokens ?? body.max_tokens, 4096);
    assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), [submitName, respondName]);
    assert.equal(body.tool_choice, 'auto');
    const { description, parameters } = body.tools.find((tool: { function: { name: string } }) => tool.function.name === name).function;
    assert.ok(description);
    for (const key of Object.keys(value)) assert.ok(parameters.properties[key].description);
    const validator = new Validator(parameters, '7');
    assert.equal(validator.validate(value).valid, true);
    return Response.json({ id: 'fixture', object: 'chat.completion', created: 0, model: body.model,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'decision', type: 'function', function: { name, arguments: JSON.stringify(value) } }] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const head = createHeadModel(() => nativeEndpoint('openai-compatible', 'deepseek-flash', 'jsonMode', 'https://gateway.test/v1'));
  for (const { invoke, value } of contracts) assert.deepEqual((await head[invoke](decisionInput, new AbortController().signal)).tool_calls?.[0]?.args, value);
  assert.equal(count, contracts.length);
});

test('an addressed human or peer artifact review uses idle admission, but its status inquiry does not', async t => {
  const participantId = 'pet:a';
  const fixtures = (['human', 'pet'] as const).flatMap((kind, index) => [
    { work: true, incoming: message(String(index * 2 + 1), { author: { kind, id: 'other' }, mentions: [{ participantId }],
      body: '[@Reviewer](participant:pet:a) 请独立复核已交付的方案，指出缺失的证据。' }) },
    { work: false, incoming: message(String(index * 2 + 2), { author: { kind, id: 'other' }, mentions: [{ participantId }],
      body: '[@Reviewer](participant:pet:a) 这项复核进行到哪了？不要重做。' }) },
  ]);
  const seen: string[] = [];
  const admitted: string[] = [];
  const replies: Array<[string, string]> = [];
  const cannotConfirm = '无法确认这项复核的状态。';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const input = JSON.parse(body.messages.find((entry: { role: string }) => entry.role === 'user').content);
    const fixture = fixtures.find(item => item.incoming.messageId === input.message.messageId);
    assert.ok(fixture);
    assert.equal(input.addressed, true);
    assert.deepEqual(input.message.mentions, [{ participantId, kind: 'pet', id: 'a' }]);
    assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), [submitName, respondName]);
    seen.push(fixture.incoming.messageId);
    const content = JSON.stringify(fixture.work ? {} : { reply: cannotConfirm });
    return Response.json({ id: 'fixture', object: 'chat.completion', created: 0, model: body.model,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'decision', type: 'function', function: { name: fixture.work ? submitName : respondName, arguments: content } }] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const model = createHeadModel(() => nativeEndpoint('openai-compatible', 'deepseek-flash'));
  const handle = createPetHead({ readExecution: emptyExecution, pet: pet('a'),
    channel: { subscribe: () => () => {},
      readContext: async () => ({ messages: [], members: [{ kind: 'pet', id: 'a', participantId }] }),
      reply: async (_pet, id, text) => { replies.push([id, text]); },
      dispatch: async (_pet, id) => { admitted.push(id); },
    },
    chooseRoute: async () => assert.fail('canonical @ is already relevant'),
    chooseResponse: model.chooseResponse,
  });
  for (const { incoming } of fixtures) await handle(incoming, new AbortController().signal);
  assert.deepEqual(seen, fixtures.map(item => item.incoming.messageId));
  assert.deepEqual(admitted, fixtures.filter(item => item.work).map(item => item.incoming.messageId));
  assert.deepEqual(replies, fixtures.filter(item => !item.work).map(item => [item.incoming.messageId, cannotConfirm]));
});

test('native Anthropic accepts distinct action calls and rejects duplicates or incomplete results', async t => {
  const calls: Array<{ tools: Array<{ name: string }>; tool_choice: unknown; output_config?: unknown }> = [];
  let content: unknown[] = [];
  let stopReason = 'tool_use';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model: 'claude-haiku-4-5',
      content, stop_reason: stopReason, usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const head = createHeadModel(() => nativeEndpoint('anthropic-compatible', 'claude-haiku-4-5', 'functionCalling'));
  const signal = new AbortController().signal;
  for (const contract of contracts) {
    const start = calls.length;
    const declaration = (id: string, name: string = contract.name) => ({ type: 'tool_use', id, name, input: contract.value });
    content = [declaration('valid')];
    stopReason = 'tool_use';
    assert.deepEqual((await head[contract.invoke](decisionInput, signal)).tool_calls?.[0]?.args, contract.value);
    content = [{ type: 'text', text: JSON.stringify(contract.value) }];
    stopReason = 'end_turn';
    assert.equal((await head[contract.invoke](decisionInput, signal)).tool_calls?.length ?? 0, 0);
    content = [{ type: 'tool_use', id: 'submit', name: submitName, input: {} },
      { type: 'tool_use', id: 'reply', name: respondName, input: { reply: 'OK' } }];
    stopReason = 'tool_use';
    assert.deepEqual((await head.chooseResponse(decisionInput, signal)).tool_calls?.map(call => call.name), [submitName, respondName]);
    let attempts = 3;
    for (const [blocks, stop] of [
      [[declaration('first'), declaration('second')], 'tool_use'],
      [[declaration('refused')], 'refusal'],
      [[declaration('truncated')], 'max_tokens'],
    ] as const) {
      content = [...blocks]; stopReason = stop;
      await assert.rejects(head[contract.invoke](decisionInput, signal));
      assert.equal(calls.length, start + ++attempts);
    }
    for (const body of calls.slice(start)) {
      assert.deepEqual(body.tools.map(entry => entry.name), [submitName, respondName]);
      assert.deepEqual(body.tool_choice, { type: 'auto' });
      assert.equal(body.output_config, undefined);
    }
  }
});

test('a canonical mention establishes relevance, not dispatch; a label or quotation cannot', async () => {
  const participantId = 'pet:a%28b%29';
  const base = { pet: pet('a(b)'), context: { messages: [], members: [{ kind: 'pet' as const, id: 'a(b)', participantId }] } };
  const named = message('2', { mentions: [{ participantId, label: 'not the current label' }], body: '[@Reviewer](participant:pet:a%28b%29)' });
  const addressedInput = { ...base, message: named };
  const matchingLabelOnly = message('3', { body: '@a(b)', mentions: [{ participantId: 'pet:other', label: 'a(b)' }] });
  const lookalike = { ...base, context: { ...base.context, messages: [named] }, message: matchingLabelOnly };
  assert.equal(isHeadAddressed(addressedInput), true);
  assert.equal(isHeadAddressed(lookalike), false);
  const calls: Array<[string, boolean | undefined]> = [];
  const handle = createPetHead({ readExecution: emptyExecution, pet: base.pet,
    channel: { subscribe: () => () => {}, readContext: async () => lookalike.context,
      reply: async () => assert.fail('bare mention need not produce text'),
      dispatch: async () => assert.fail('bare mention is not admission'),
    },
    chooseRoute: async input => { calls.push(['relevance', input.addressed]); return route(false); },
    chooseResponse: async input => { calls.push(['dispatch', input.addressed]); return response(false); },
  });
  const signal = new AbortController().signal;
  await handle(named, signal);
  await handle(matchingLabelOnly, signal);
  assert.deepEqual(calls, [['dispatch', true], ['relevance', false]]);
});

test('Session progress is read once, only on request; a missing snapshot does not prevent submission', async () => {
  for (const mode of ['submit', 'progress', 'both', 'ignore'] as const) {
    const calls: string[] = [];
    const source = message('1', { body: 'Do A.' });
    const handle = createPetHead({
      pet: pet('a'),
      channel: { subscribe: () => () => {},
        readContext: async () => ({ messages: [] }),
        readMessage: async (_, id) => { assert.equal(id, source.messageId); calls.push('source'); return source; },
        readBoundSessionId: async () => { calls.push('binding'); return 'session'; },
        dispatch: async (_, id, _signal, sessionId) => { assert.equal(id, '3'); assert.equal(sessionId, 'session'); calls.push('submit'); },
        reply: async (_, _id, text) => { assert.equal(text, 'Progress reply'); calls.push('reply'); },
      },
      chooseRoute: async input => {
        assert.deepEqual(Object.keys(input).sort(), ['addressed', 'context', 'message', 'pet']);
        calls.push('relevance');
        return route(input.message.messageId === '3');
      },
      readExecution: target => {
        assert.deepEqual(target, { sessionId: 'session', scope: { namespace: 'channel', id: source.channelId } });
        calls.push('readExecution');
        return { active: { dispatchId: 'dispatch-a-answer', sessionId: 'session', scope: target.scope, requestId: 'request-a', enqueuedAt: '', resumesDispatchId: 'dispatch-a', sourceMessageId: source.messageId },
          queued: [], recent: [{ dispatchId: 'dispatch-b-answer', state: 'completed',
            resumesDispatchId: 'dispatch-b', sourceMessageId: 'older-message' }] };
      },
      readSession: async id => {
        assert.equal(id, 'session');
        calls.push('readSession');
        if (mode === 'both') throw new Error('Session unavailable');
        return { session: { sessionId: id, activeRun: { state: 'running', requestId: 'request-a', activity: 'using_tool' }, currentPlan: { items: [{ task: 'Unattributed milestone', status: 'completed' }] } } } as Awaited<ReturnType<import('pinpawo/host-runtime').PetSessionPort['snapshot']>>;
      },
      chooseResponse: async input => {
        assert.deepEqual(input.activeExecution, { messageId: '1', kind: 'review-answer' });
        assert.deepEqual(input.recent, [
          { messageId: 'older-message', status: 'completed', kind: 'review-answer' },
        ]);
        assert.equal(input.activeSource, source);
        if (input.canReadSession) {
          assert.equal(input.session, undefined);
          calls.push('choose');
          return mode === 'submit' ? response(true) : tool({}, readSessionName);
        }
        assert.deepEqual(input.session, mode !== 'both'
          ? { messageId: '1', activeRunState: 'running', activity: 'using_tool' } : null);
        calls.push('respond');
        return mode === 'ignore' ? new AIMessage('Not a tool call') : response(mode === 'both', 'Progress reply');
      },
    });
    const signal = new AbortController().signal;
    await handle(message('2'), signal);
    await handle(message('3'), signal);
    const prefix = ['binding', 'readExecution', 'relevance', 'binding', 'readExecution', 'relevance', 'source', 'choose'];
    assert.deepEqual(calls, [...prefix, ...(mode === 'submit' ? ['submit']
      : ['readSession', ...(mode === 'both' ? [] : ['binding', 'readExecution']), 'respond', ...(mode === 'both' ? ['submit'] : []), ...(mode === 'ignore' ? [] : ['reply'])])]);
  }
});

const observed = (id: string) => ({
  dispatchId: 'dispatch-' + id, requestId: 'request-' + id, sessionId: 'bound', enqueuedAt: '',
  scope: { namespace: 'channel', id: 'team' }, origin: { namespace: 'channel', id },
});
const stopCall = { name: 'pet_head_stop_work', id: 'stop', args: { sourceMessageId: 'A' } };
const submitCall = { name: submitName, id: 'submit', args: { excerpts: ['优先检查 B。'], replacePending: true } };

test('relevance sees no execution data and cannot move an unaddressed stop from A to B', async () => {
  for (const [changed, sourceMessageId] of [
    [true, 'A'], [true, 'B'], [true, undefined], [false, 'B'], [false, undefined],
  ] as const) {
    const active = observed('A');
    const effects: string[] = [];
    const mock = mockEndpoint([
      () => { if (changed) Object.assign(active, observed('B')); return route(true); },
      tool(sourceMessageId ? { sourceMessageId } : {}, stopCall.name),
    ]);
    const model = createHeadModel(() => mock.endpoint);
    const handle = createPetHead({
      pet: pet('a'), ...model, readExecution: () => ({ active, queued: [], recent: [] }),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        readBoundSessionId: async () => 'bound',
        stop: async (_, __, target) => { effects.push(target.dispatchId); },
        dispatch: async () => { effects.push('submit'); },
        reply: async () => { effects.push('reply'); },
      },
    });
    await handle(message('3', { body: '停掉刚才那个。' }), new AbortController().signal);
    const [relevance, decision] = mock.calls.map(call => JSON.parse((call.messages as string[][])[1]![1]!));
    assert.deepEqual(Object.keys(relevance), ['pet', 'context', 'message', 'addressed']);
    assert.deepEqual(decision.activeExecution, { messageId: 'A' });
    assert.deepEqual(effects, ['reply']);
  }
});

test('the Session sample cannot attribute another request, a later execution or a retained Plan to A', async () => {
  for (const change of ['request', 'execution', 'source', 'session', 'none']) {
    let active = observed('A');
    const mock = mockEndpoint([route(true), tool({}, readSessionName), response(false, 'Status only.')]);
    const handle = createPetHead({
      pet: pet('a'), ...createHeadModel(() => mock.endpoint),
      readExecution: () => ({ active, queued: [], recent: [] }),
      readSession: async sessionId => {
        if (change === 'execution') active = observed('B');
        if (change === 'source') active = { ...active, origin: observed('B').origin };
        return { version: 5, session: { sessionId: change === 'session' ? 'other' : sessionId, kind: 'chat',
          activeRun: { requestId: change === 'request' ? 'request-B' : 'request-A', state: 'running', activity: 'using_tool' },
          pendingInterrupt: null, timeline: [],
          currentPlan: { items: [{ id: 'p', capability: 'private', task: 'B only', status: 'active' }] },
        } };
      },
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }), readBoundSessionId: async () => 'bound',
        reply: async () => {}, dispatch: async () => assert.fail('progress is read-only'),
      },
    });
    await handle(message('3', { body: 'A 做到哪了？', replyTo: 'A' }), new AbortController().signal);
    const payload = JSON.parse((mock.calls[2]!.messages as string[][])[1]![1]!);
    assert.deepEqual(payload.session, change === 'none'
      ? { messageId: 'A', activeRunState: 'running', activity: 'using_tool' } : null);
    assert.doesNotMatch(JSON.stringify(payload), /B only|request-A|request-B|dispatch-A|dispatch-B/);
  }
});

test('independent submission replacing pending requests survives stop refusal, runs serially, and is never retried on a failed notice', async () => {
  for (const failed of ['stop', 'dispatch', 'reply']) {
    const entered = deferred<void>(), release = deferred<void>();
    const effects: unknown[] = [];
    const mock = mockEndpoint([route(true), new AIMessage({ content: '', tool_calls: [submitCall, stopCall] })]);
    const handle = createPetHead({
      pet: pet('a'), ...createHeadModel(() => mock.endpoint),
      readExecution: () => ({ active: observed('A'), queued: [], recent: [] }),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }), readBoundSessionId: async () => 'bound',
        stop: async (_, __, target) => {
          effects.push(target.dispatchId);
          entered.resolve();
          await release.promise;
          if (failed === 'stop') throw new Error('refused');
        },
        dispatch: async (_, id, _signal, session, priority, text) => {
          effects.push({ id, session, priority, text });
          if (failed === 'dispatch') throw new Error('refused');
        },
        reply: async (_, __, body) => {
          effects.push(body);
          if (failed === 'reply') throw new Error('notification failed');
        },
      },
    });
    const result = handle(message('3', { body: '停止 A。另外，优先检查 B。' }), new AbortController().signal);
    await entered.promise;
    assert.deepEqual(effects, ['dispatch-A']);
    release.resolve();
    if (failed === 'stop') await result;
    else await assert.rejects(result, new RegExp('processing failed: ' + failed));
    assert.deepEqual(effects, ['dispatch-A', { id: '3', session: 'bound', priority: true, text: '优先检查 B。' },
      [failed === 'stop' ? '未能确认原执行已停止。' : '原执行已中断。',
        failed === 'dispatch' ? '未能确认新请求已提交。' : '新请求已提交。'].join('\n\n')]);
  }
});

for (const { condition, refuse } of [
  { condition: '财务确认', refuse: false },
  { condition: '确认 A 停止', refuse: true },
]) {
  test(`an explicit stop does not authorize work conditional on ${condition}`, async () => {
    const effects: string[] = [];
    const clarification = `未核实「${condition}」，未提交 B。`;
    const handle = createPetHead({
      pet: pet('a'), chooseRoute: relevant, readExecution: () => ({ active: observed('A'), queued: [], recent: [] }),
      chooseResponse: async () => new AIMessage({ content: '', tool_calls: [
        stopCall, { name: respondName, args: { reply: clarification }, id: 'reply' },
      ] }),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }), readBoundSessionId: async () => 'bound',
        stop: async (_, __, target) => {
          effects.push(target.dispatchId);
          if (refuse) throw new Error('refused');
        },
        dispatch: async () => { effects.push('submit'); },
        reply: async (_, __, text) => { effects.push(text); },
      },
    });
    await handle(message('3', { body: `停止 A。只有${condition}以后才能做 B。` }), new AbortController().signal);
    const outcome = refuse ? '未能确认原执行已停止。' : '原执行已中断。';
    assert.deepEqual(effects, ['dispatch-A', clarification + '\n\n' + outcome]);
  });
}

test('a stale stop cannot retarget or suppress the independent submission and factual reply', async () => {
  let active = observed('A');
  const effects: unknown[] = [];
  const mock = mockEndpoint([route(true), () => {
    active = observed('B');
    return new AIMessage({ content: '', tool_calls: [
      { name: respondName, id: 'reply', args: { reply: '尚未核实进度。' } },
      { name: submitName, id: 'submit', args: { excerpts: ['导出退款表。', '退款表只含四月，不含五月。'] } },
      stopCall,
    ] });
  }]);
  const handle = createPetHead({
    pet: pet('a'), ...createHeadModel(() => mock.endpoint),
    readExecution: () => ({ active, queued: [], recent: [] }),
    channel: {
      subscribe: () => () => {}, readContext: async () => ({ messages: [] }), readBoundSessionId: async () => 'bound',
      stop: async (_, __, target) => { effects.push(target); },
      dispatch: async (_, id, _signal, session, priority, text) => { effects.push({ id, session, priority, text }); },
      reply: async (_, __, body) => { effects.push(body); },
    },
  });
  await handle(message('3', { body: '导出退款表。旧的核对停掉。退款表只含四月，不含五月。进度如何？' }), new AbortController().signal);
  assert.deepEqual(effects, [
    { id: '3', session: 'bound', priority: undefined, text: '导出退款表。\n退款表只含四月，不含五月。' },
    '尚未核实进度。\n\n执行状态已变化，没有发起停止。\n\n新请求已提交。',
  ]);
});

test('a standalone submission selecting the complete message forwards the original without excerpts', async () => {
  const body = '执行测试命令。\n若遇审批，等我确认。';
  for (const excerpts of [[body], ['执行测试命令。', '若遇审批，等我确认。']]) {
    const dispatched: unknown[] = [];
    const handle = createPetHead({
      pet: pet('a'), chooseRoute: relevant, readExecution: () => ({ queued: [], recent: [] }),
      chooseResponse: async () => tool({ excerpts }, submitName),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        dispatch: async (_, id, _signal, _session, _priority, text) => { dispatched.push({ id, text }); },
        reply: async () => {},
      },
    });
    await handle(message('3', { body }), new AbortController().signal);
    assert.deepEqual(dispatched, [{ id: '3', text: undefined }]);
  }
});

test('ambiguous work excerpts and malformed sibling calls are rejected before any control effect', async () => {
  const body = '停止 A。另外，优先检查 B。';
  const reply = { name: respondName, id: 'reply', args: { reply: 'OK' } };
  const read = { name: readSessionName, args: {}, id: 'read' };
  for (const tool_calls of [
    [stopCall, stopCall], [stopCall, submitCall, submitCall], [submitCall, reply, reply],
    [stopCall, submitCall, { ...reply, args: { reply: 42 } }],
    [submitCall, { ...stopCall, args: { dispatchId: 'A' } }],
    [submitCall, { ...stopCall, args: { runId: 'A' } }],
    [stopCall, read], [read, submitCall], [reply, read], [read, read],
    ...[undefined, [], ['  '], [body], ['停止 A。', '另外，优先检查 B。'], ['Not part of the request'],
      ['优先检查', '另外'], ['优先检查', '检查 B。']].map(excerpts => [
      stopCall, { ...submitCall, args: { excerpts } },
    ]),
  ]) {
    const effects: string[] = [];
    const handle = createPetHead({
      pet: pet('a'), chooseRoute: relevant, readExecution: () => ({ active: observed('A'), queued: [], recent: [] }),
      readSession: async () => { effects.push('read'); return undefined; },
      chooseResponse: async () => new AIMessage({ content: '', tool_calls }),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }), readBoundSessionId: async () => 'bound',
        stop: async () => { effects.push('stop'); }, dispatch: async () => { effects.push('submit'); },
        reply: async () => { effects.push('reply'); },
      },
    });
    await assert.rejects(handle(message('3', { body }), new AbortController().signal), /Invalid Pet Head/);
    assert.deepEqual(effects, ['reply']);
  }
});

test('direct and interim Head replies fit 500 graphemes including any dispatch failure', async () => {
  const cluster = '👩🏽‍💻';
  for (const submit of [false, true]) {
    const replies: string[] = [];
    const handle = createPetHead({
      pet: pet('a'), readExecution: emptyExecution, chooseRoute: relevant,
      chooseResponse: async () => response(submit, '文'.repeat(498) + cluster + 'e\u0301文'),
      channel: {
        subscribe: () => () => {}, readContext: async () => ({ messages: [] }),
        reply: async (_, __, text) => { replies.push(text); },
        dispatch: async () => { throw new Error('synthetic failure'); },
      },
    });
    const run = handle(message('1'), new AbortController().signal);
    if (submit) await assert.rejects(run, /dispatch/);
    else await run;
    assert.equal(replies.length, 1);
    assert.equal(Array.from(new Intl.Segmenter().segment(replies[0]!)).length, 500);
    if (submit) assert.ok(replies[0]!.endsWith('未能确认新请求已提交。'));
    else assert.equal(replies[0], '文'.repeat(498) + cluster + '…');
  }
});

test('a summary request binds no tools and discards calls, refusal and incomplete output', async () => {
  const transport = mockEndpoint([
    response(false, 'ignored'),
    new AIMessage({ content: 'partial', response_metadata: { finish_reason: 'length' } }),
    new AIMessage({ content: 'blocked', response_metadata: { stop_reason: 'refusal' } }),
    new AIMessage('结果'),
  ]);
  const model = createHeadModel(() => transport.endpoint);
  const signal = new AbortController().signal;
  for (const expected of [undefined, undefined, undefined, '结果']) {
    assert.equal(await model.summarize('## 公开正文', signal), expected);
  }
  assert.ok(transport.calls.every(call => call.mode === 'unbound' && call.signal === signal));
  assert.equal(transport.binding(), undefined);
});
