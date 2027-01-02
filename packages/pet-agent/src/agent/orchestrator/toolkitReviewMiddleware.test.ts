import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, END, MemorySaver, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { ReviewPolicies } from '../../autoReview/reviewPolicies';
import { exactAuthorization, toolAuthorizationMatcherKey } from '../../autoReview/reviewAuthorizations';
import { createSubagent } from '../../subagent/createSubagent';
import type { SubagentResult } from '../../types/subagent';
import { makeToolProtocolSafe } from '../messages';
import { readPendingInterrupt } from './interrupt/readPendingInterrupt';
import { createToolAuthorizationRecorder } from './runtime/authorization';
import { resolveToolkitExecution } from './subagentDispatch';
import { createToolkitReviewMiddleware, readRejectedActionKeys, type ToolkitReviewBinding, type ToolkitReviewRuntimeContext } from './toolkitReviewMiddleware';

test('ToolkitReviewMiddleware returns no update when no tool call needs review', async () => {
  const binding = {
    toolkit: { name: 'guarded-toolkit' },
    toolName: 'guarded_tool',
    reviewPolicy: {},
  } as unknown as ToolkitReviewBinding;
  const middleware = createToolkitReviewMiddleware([binding], {
    models: {},
    messages: [],
  } as unknown as ToolkitReviewRuntimeContext);
  const afterModel = middleware?.afterModel;
  assert.ok(afterModel && typeof afterModel === 'object');

  // LangChain writes back the whole state for any non-undefined result, so an
  // allowed batch must not return `{}`.
  const update = await afterModel.hook({
    messages: [
      new HumanMessage('list files'),
      new AIMessage({ content: '', tool_calls: [{ id: 'call-1', name: 'unreviewed_tool', args: {} }] }),
    ],
  } as never, {} as never);
  assert.equal(update, undefined);
});

function write(id: string, path: string): ToolCall {
  return { id, name: 'record', args: { url: `https://desk.test/${path}` } };
}

const observe = { id: 'inspect', name: 'inspect', args: {} };
const runId = 'worker-review';
const config = { configurable: { thread_id: 'worker' } };

function fixture(batches: ToolCall[][], options: {
  review?: ToolkitReviewBinding['reviewPolicy'];
  generation?: string;
  rejectedActionKeys?: string[];
  decision?: BaseChatModel;
} = {}) {
  const effects: string[] = [];
  const inputs: BaseMessage[][] = [];
  const results: SubagentResult[] = [];
  const grants: string[][] = [];
  const events: string[] = [];
  const checkpoint = new MemorySaver();
  class Script extends BaseChatModel {
    _llmType() { return 'per-call-review'; }
    bindTools() { return this; }
    async _generate(messages: BaseMessage[]) {
      const calls = batches[inputs.length];
      inputs.push(messages);
      const message = new AIMessage({ id: 'provider-action', content: calls ? '' : 'Reported.', tool_calls: calls });
      return { generations: [{ message, text: message.text }] };
    }
  }
  const model = new Script({});
  const record = tool(({ url }) => {
    effects.push(url);
    return `Recorded ${url}`;
  }, { name: 'record', description: 'Record one URL.', schema: z.object({ url: z.string() }) });
  const inspect = tool(() => {
    effects.push('inspected');
    return 'Inspect result';
  }, { name: 'inspect', description: 'Inspect.', schema: z.object({}) });
  const makeGraph = () => new StateGraph(MessagesAnnotation)
    .addNode('worker', async (state, runnableConfig) => {
      const authorizations = createToolAuthorizationRecorder([]);
      const { tools, middleware } = await resolveToolkitExecution([{
        name: 'desk', description: 'Desk tools.',
        tools: [{ tool: record, review: options.review ?? ReviewPolicies.required({ authorization: 'url_origin' }) }, { tool: inspect }],
      }], undefined, {
        models: { act: model, decision: options.decision }, messages: state.messages,
        globalReviewPolicy: options.decision && { mode: 'auto_authorization' },
        rejectedActionKeys: options.rejectedActionKeys,
        reviewCapabilities: { humanReview: true, sessionAuthorization: true },
        emitRuntimeEvent: event => { events.push(event.name); },
        authorization: authorizations, authorizationGeneration: options.generation ?? 'registry-generation',
      });
      const result = await createSubagent({
        model, tools, middleware, messages: state.messages, runnableConfig, promptSections: [],
        maxIterations: batches.length + 1,
        runtimeContext: { executionScope: { runId, delegationId: 'delegate', threadId: 'worker' } },
      });
      results.push(result);
      grants.push(authorizations.snapshot().map(item => toolAuthorizationMatcherKey(item.matcher)));
      return { messages: result.messages };
    }).addEdge(START, 'worker').addEdge('worker', END).compile({ checkpointer: checkpoint });
  const start = () => makeGraph().invoke({ messages: [new HumanMessage('Process the requests.')] }, config);
  const pending = async () => readPendingInterrupt(await makeGraph().getState(config));
  const resume = async (...choices: string[]) => {
    const review = await pending();
    assert.ok(review);
    const decisions = choices.map((selectedOptionId, index) => ({
      reviewId: review.payload.reviews[index].id, selectedOptionId,
      ...(selectedOptionId === 'respond' && { input: { message: 'Use another desk.' } }),
    }));
    return makeGraph().invoke(new Command({ resume: { [review.interruptId]: { decisions } } }), config);
  };
  return { start, pending, resume, effects, inputs, results, grants, events };
}

test('same-batch recovery runs once before review and pairs approved and declined receipts', async () => {
  const run = fixture([[write('same', 'one'), write('same', 'one'), write('   ', 'two')]]);
  await run.start();
  const pending = await run.pending();
  assert.equal(pending?.payload.reviews.length, 2);
  assert.deepEqual(run.effects, []);
  await run.resume('approve', 'reject');
  assert.deepEqual(run.effects, [write('same', 'one').args.url]);
  const next = run.inputs[1];
  const calls = next.find(m => AIMessage.isInstance(m) && m.tool_calls?.some(c => c.name === 'record')) as AIMessage;
  const [a, b] = calls.tool_calls!;
  assert.equal(a.id, 'same');
  assert.ok(b.id?.trim() && b.id !== a.id);
  const receipts = next.filter(ToolMessage.isInstance);
  assert.equal(receipts.find(m => m.tool_call_id === a.id)?.status, 'success');
  assert.equal(receipts.find(m => m.tool_call_id === b.id)?.status, 'error');
  assert.equal(await run.pending(), null);
});

test('conflicting call IDs stop a mixed batch before review or exempt tool execution', async () => {
  const run = fixture([[observe, write('same', 'one'), write('same', 'two')]]);
  await assert.rejects(run.start(), { name: 'ToolCallProtocolError' });
  assert.equal(await run.pending(), null);
  assert.deepEqual(run.effects, []);
  assert.equal(run.inputs.length, 1);
});

test('one Worker executes each approved and exempt call once and feeds every decision to its next model call', async () => {
  const accepted = write('accept', 'approved');
  const declined = write('reject', 'declined');
  const redirected = write('respond', 'redirected');
  const another = write('accept', 'another');
  const run = fixture([
    [declined, accepted, observe, redirected],
    [write('retry', 'declined'), another, write('retry-2', 'redirected')],
  ]);
  await run.start();
  assert.equal((await run.pending())?.payload.reviews.length, 3);
  await run.resume('reject', 'approve-and-authorize-thread');
  assert.equal(run.inputs.length, 1);
  assert.deepEqual(run.effects, []);
  await run.resume('reject', 'approve-and-authorize-thread', 'respond');
  assert.equal(await run.pending(), null);
  assert.deepEqual(run.effects.sort(), ['inspected', accepted.args.url, another.args.url].sort());
  assert.deepEqual(run.grants, [['url_origin:https://desk.test']]);
  assert.equal(run.inputs.length, 3);
  const receipts = run.inputs[1].filter(ToolMessage.isInstance);
  assert.equal(receipts.length, 4);
  const byCall = new Map(receipts.map(message => [message.tool_call_id, message]));
  assert.equal(byCall.get('accept')?.text, `Recorded ${accepted.args.url}`);
  assert.equal(byCall.get('inspect')?.text, 'Inspect result');
  assert.equal(JSON.parse(byCall.get('reject')!.text).source, 'human_reject');
  assert.equal(JSON.parse(byCall.get('respond')!.text).reason, 'Use another desk.');
  const [result] = run.results;
  assert.equal(result.output, 'Reported.');
  assert.equal(result.messages.at(-1)?.text, 'Reported.');
  assert.notEqual(result.messages.at(-1)?.id, 'provider-action');
  assert.deepEqual(makeToolProtocolSafe(result.messages).removedMessageIds, []);
  const all = result.messages.filter(ToolMessage.isInstance);
  assert.equal(new Set(all.map(message => message.tool_call_id)).size, all.length);
  assert.equal(all.filter(message => message.status === 'error').length, 4);
  assert.deepEqual(readRejectedActionKeys(result.state, runId), [declined, redirected].map(call =>
    toolAuthorizationMatcherKey(exactAuthorization(['desk', call.name, call.args]))));
  assert.deepEqual(readRejectedActionKeys(result.state, 'next-run'), []);
});

test('one-time approval cannot authorize a later call with the same ID, even after another rejection', async () => {
  const run = fixture([
    [write('same', 'first'), write('other', 'declined')],
    [write('same', 'changed')],
    [write('repeat', 'declined')],
  ]);
  await run.start();
  const first = await run.pending();
  await run.resume('approve', 'reject');
  const second = await run.pending();
  assert.ok(second);
  assert.notEqual(second.payload.reviews[0].id, first?.payload.reviews[0].id);
  await run.resume('reject');
  assert.equal(await run.pending(), null);
  assert.equal(run.inputs.length, 4);
  assert.deepEqual(run.effects, ['https://desk.test/first']);
  assert.equal(readRejectedActionKeys(run.results[0].state, runId).length, 2);
  assert.deepEqual(makeToolProtocolSafe(run.results[0].messages).removedMessageIds, []);
});

test('a different delegation of the same run honors the refusal even with a fresh provider ID', async () => {
  const call = write('new-id', 'declined');
  const key = toolAuthorizationMatcherKey(exactAuthorization(['desk', call.name, call.args]));
  const run = fixture([[call, observe]], { rejectedActionKeys: [key] });
  await run.start();
  assert.equal(await run.pending(), null);
  assert.deepEqual(run.effects, ['inspected']);
  const denied = run.inputs[1].find(message => ToolMessage.isInstance(message) && message.tool_call_id === call.id);
  assert.ok(denied && ToolMessage.isInstance(denied));
  assert.equal(denied.status, 'error');
  assert.equal(JSON.parse(denied.text).source, 'previously_declined');
  assert.deepEqual(readRejectedActionKeys(run.results[0].state, runId), []);
});

test('thread grants from a mixed response survive the same Worker pausing for another review', async () => {
  const different = { id: 'third', name: 'record', args: { url: 'https://other.test/report' } };
  const run = fixture([
    [write('first', 'approved'), write('second', 'declined')],
    [different],
    [write('fourth', 'next'), write('fifth', 'declined')],
  ]);
  await run.start();
  await run.resume('approve-and-authorize-thread', 'reject');
  assert.equal((await run.pending())?.payload.reviews.length, 1);
  await run.resume('approve');
  assert.equal((await run.pending())?.interruptId, undefined);
  assert.deepEqual(run.effects, ['https://desk.test/approved', different.args.url, 'https://desk.test/next']);
  assert.equal(run.events.filter(name => name === 'tool_authorization_recorded').length, 1);
  assert.deepEqual(run.grants, [['url_origin:https://desk.test']]);
});

test('a rebuilt request policy cannot remove a pending rejection or an earlier policy block', async () => {
  const policy = ReviewPolicies.required();
  const run = fixture([[write('a', 'review'), write('b', 'blocked'), observe]], {
    review: policy,
  });
  const request = policy.request;
  policy.request = ctx => (ctx.input as { url: string }).url.endsWith('/blocked')
    ? { type: 'block', reason: 'Blocked.' } : request(ctx);
  await run.start();
  assert.equal((await run.pending())?.payload.reviews.length, 1);
  policy.request = () => null;
  await run.resume('reject');
  assert.deepEqual(run.effects, ['inspected']);
  const errors = run.inputs[1].filter(ToolMessage.isInstance).filter(message => message.status === 'error');
  assert.deepEqual(errors.map(message => JSON.parse(message.text).source).sort(), ['human_reject', 'policy_block']);
  assert.equal(readRejectedActionKeys(run.results[0].state, runId).length, 1);
});

test('the quick check and policy model run once even if the quick decision changes during review', async () => {
  let quickChecks = 0;
  let policyCalls = 0;
  let paused = false;
  const run = fixture([[write('a', 'allowed'), write('b', 'review')]], {
    review: ReviewPolicies.required({ canAutoApprove: ({ input }) => {
      quickChecks++;
      return paused || (input as { url: string }).url.endsWith('/allowed');
    } }),
    decision: { withStructuredOutput: () => ({ invoke: async () => {
      policyCalls++;
      return { riskScore: 10, reason: 'Needs review.' };
    } }) } as unknown as BaseChatModel,
  });
  await run.start();
  assert.equal((await run.pending())?.payload.reviews.length, 1);
  paused = true;
  await run.resume('reject');
  assert.equal(quickChecks, 2);
  assert.equal(policyCalls, 1);
  assert.deepEqual(run.effects, ['https://desk.test/allowed']);
});

test('a different registry generation cannot use earlier grants or issue new ones from the old form', async () => {
  const options = { generation: 'original' };
  const run = fixture([
    [write('one', 'first')],
    [write('two', 'covered'), observe, { id: 'three', name: 'record', args: { url: 'https://other.test/report' } }],
  ], options);
  await run.start();
  await run.resume('approve-and-authorize-thread');
  assert.equal((await run.pending())?.payload.reviews.length, 1);
  options.generation = 'replacement';
  await run.resume('approve-and-authorize-thread');
  assert.deepEqual(run.effects, ['https://desk.test/first', 'inspected']);
  assert.deepEqual(run.grants, [[]]);
  const errors = run.inputs[2].filter(ToolMessage.isInstance).filter(message => message.status === 'error');
  assert.deepEqual(errors.map(message => message.tool_call_id).sort(), ['three', 'two']);
});

test('returning to an earlier registry does not restore a discarded Worker grant', async () => {
  const options = { generation: 'original' };
  const run = fixture([
    [write('one', 'first')],
    [{ id: 'two', name: 'record', args: { url: 'https://other.test/two' } }],
    [{ id: 'three', name: 'record', args: { url: 'https://other.test/three' } }],
    [write('again', 'first')],
  ], options);
  await run.start();
  await run.resume('approve-and-authorize-thread');
  options.generation = 'replacement';
  await run.resume('approve');
  options.generation = 'original';
  await run.resume('approve');
  assert.ok(await run.pending());
  await run.resume('reject');
  assert.deepEqual(run.grants, [[]]);
  assert.deepEqual(run.effects, ['https://desk.test/first', 'https://other.test/two', 'https://other.test/three']);
});

test('only a matching one-time approval survives a change of authorization generation', async () => {
  const review = ReviewPolicies.required();
  const options = { review, generation: 'original' };
  const run = fixture([[write('a', 'allowed'), write('b', 'changed'), write('c', 'denied')]], options);
  await run.start();
  const request = review.request;
  options.generation = 'new';
  review.request = ctx => (ctx.input as { url: string }).url.endsWith('/changed')
    ? { type: 'block', reason: 'New restriction.' } : request(ctx);
  await run.resume('approve', 'approve', 'reject');
  assert.deepEqual(run.effects, ['https://desk.test/allowed']);
  assert.deepEqual(run.grants, [[]]);
  const errors = run.inputs[1].filter(ToolMessage.isInstance).filter(message => message.status === 'error');
  assert.deepEqual(errors.map(message => [message.tool_call_id, JSON.parse(message.text).source]).sort(),
    [['b', 'policy_block'], ['c', 'human_reject']]);
});
