import assert from 'node:assert/strict';
import test from 'node:test';
import { RunnableLambda } from '@langchain/core/runnables';
import '@langchain/langgraph';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { NodeSDK } from '@opentelemetry/sdk-node';
import './eval';
import { createEvalLangfuse } from './trace-langfuse';

const config = {
  LANGFUSE_BASE_URL: 'http://127.0.0.1', LANGFUSE_PUBLIC_KEY: 'test-public', LANGFUSE_SECRET_KEY: 'test-secret',
};

test('the optional exporter can be disabled, incomplete or unavailable', async t => {
  const start = t.mock.method(NodeSDK.prototype, 'start', () => { throw new Error('unavailable'); });
  t.mock.method(console, 'warn', () => {});
  for (const env of [
    config,
    { EVAL_LANGFUSE: 'true', ...config, LANGFUSE_BASE_URL: '' },
    { EVAL_LANGFUSE: 'true', ...config, LANGFUSE_SECRET_KEY: '' },
    { EVAL_LANGFUSE: 'true', ...config },
  ]) {
    const tracing = createEvalLangfuse(env);
    assert.equal(tracing.callback('cold-chain'), undefined);
    await tracing.shutdown();
  }
  assert.equal(start.mock.callCount(), 1);
});

test('both Root turns reach Langfuse under their sample session before shutdown', async t => {
  // Observe native OTEL spans in memory without sending any network traffic.
  const ended = t.mock.method(LangfuseSpanProcessor.prototype, 'onEnd', () => {});
  const stop = t.mock.method(LangfuseSpanProcessor.prototype, 'shutdown');
  const tracing = createEvalLangfuse({ EVAL_LANGFUSE: 'true', ...config });
  const run = RunnableLambda.from(async (turn: number) => ({ turn }));
  try {
    await Promise.all(['one', 'two'].map(async sample => {
      const callback = tracing.callback(sample);
      assert.ok(callback);
      await RunnableLambda.from(async () => {
        for (const turn of [1, 2]) await run.invoke(turn);
      }).invoke({ sample }, { callbacks: [callback], runName: sample });
    }));
  } finally {
    await tracing.shutdown();
  }
  const spans = ended.mock.calls.map(call => call.arguments[0]!);
  assert.equal(stop.mock.callCount(), 1);
  const roots = spans.filter(span => !span.parentSpanContext);
  assert.deepEqual(roots.map(span => span.attributes['session.id']).sort(), ['one', 'two']);
  for (const root of roots) {
    assert.equal(spans.filter(span => span.spanContext().traceId === root.spanContext().traceId).length, 3);
  }
});
