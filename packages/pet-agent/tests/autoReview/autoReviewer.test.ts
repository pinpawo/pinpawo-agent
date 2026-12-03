import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ensureConfig, RunnableLambda, type RunnableConfig } from '@langchain/core/runnables';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import { createAutoReviewer } from '../../src/autoReview/autoReviewer';
import { buildReviewSpec } from '../../src/types/reviewSpec';
import type { AutoReviewAction } from '../../src/autoReview/types';

function action(input: unknown): AutoReviewAction {
  return { toolkitName: 'example', toolName: 'write', input,
    review: buildReviewSpec({ view: { kind: 'plain', body: 'Write a report' }, options: [] }) };
}

test('AutoReviewer runs without Root, AgentModels, session or a Toolkit runtime', async () => {
  let invocations = 0;
  const model = { withStructuredOutput: () => ({ invoke: async (_messages: unknown, config: { callbacks: unknown[] }) => {
    invocations++;
    assert.deepEqual(config.callbacks, []);
    return { riskScore: 4, reason: 'Limited recovery cost.' };
  } }) } as unknown as BaseChatModel;
  const reviewer = createAutoReviewer({ model });
  for (const path of ['/project/a', '/project/b']) {
    const result = await reviewer.assess({ reviews: [action({ path, content: 'report' })] });
    assert.deepEqual(result, { complete: true, assessment: { riskScore: 4, reason: 'Limited recovery cost.' } });
    // The domain returns evidence, not a strict/relaxed approval or persisted grant.
    assert.equal('grant' in result, false);
    assert.equal('authorized' in result, false);
  }
  assert.equal(invocations, 2);
});

test('AutoReviewer preserves budget failure and leaves model failure handling to its caller', async () => {
  let invocations = 0;
  const failure = new Error('model unavailable');
  const model = { withStructuredOutput: () => ({ invoke: async () => { invocations++; throw failure; } }) } as unknown as BaseChatModel;
  const reviewer = createAutoReviewer({ model, structuredOutput: { autoRepair: false } });
  assert.deepEqual(await reviewer.assess({ reviews: [action({ content: 'x'.repeat(140_000) })] }), { complete: false });
  assert.equal(invocations, 0);
  await assert.rejects(reviewer.assess({ reviews: [action({ path: '/project/a' })] }), error => error === failure);
  assert.equal(invocations, 1);
});

test('AutoReviewer reads a null or missing reason as empty', async () => {
  const replies: unknown[] = [{ riskScore: 1, reason: null }, { riskScore: 2 }];
  const model = { withStructuredOutput: () => ({ invoke: async () => replies.shift() }) } as unknown as BaseChatModel;
  const reviewer = createAutoReviewer({ model, structuredOutput: { autoRepair: false } });
  for (const riskScore of [1, 2]) {
    assert.deepEqual(await reviewer.assess({ reviews: [action({ path: '/project/a' })] }),
      { complete: true, assessment: { riskScore, reason: '' } });
  }
});

test('private assessment inherits cancellation and trace context while clearing public callbacks', async () => {
  // LangGraph initializes this in production; this standalone reviewer fixture
  // deliberately has no graph or agent runtime dependency.
  AsyncLocalStorageProviderSingleton.initializeGlobalInstance(new AsyncLocalStorage());
  const controller = new AbortController();
  const reason = new Error('stop private review');
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let calls = 0;
  const model = { withStructuredOutput: () => ({ invoke: async (_messages: unknown, config?: RunnableConfig) => {
    calls++;
    const effective = ensureConfig(config);
    assert.equal(effective.signal, controller.signal);
    assert.equal(effective.metadata?.usageScope, 'review');
    assert.equal(effective.configurable?.thread_id, 'private-review');
    assert.deepEqual(effective.callbacks, []);
    start();
    controller.abort(reason);
    throw reason;
  } }) } as unknown as BaseChatModel;
  const reviewer = createAutoReviewer({ model });
  const assessment = RunnableLambda.from(() => reviewer.assess({ reviews: [action({ path: '/project/a' })] })).invoke(undefined, {
    callbacks: [{ handleLLMNewToken: () => assert.fail('private text must not reach the public stream') }],
    signal: controller.signal, metadata: { usageScope: 'review' }, configurable: { thread_id: 'private-review' },
  });
  const rejected = assert.rejects(assessment, error => error === reason);
  await started;
  await rejected;
  assert.equal(calls, 1);
});
