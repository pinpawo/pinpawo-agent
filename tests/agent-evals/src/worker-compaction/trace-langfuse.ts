import { awaitAllCallbacks } from '@langchain/core/callbacks/promises';
import { CallbackHandler } from '@langfuse/langchain';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { NodeSDK } from '@opentelemetry/sdk-node';

// One SDK per eval process. Group a sample's Root turns by session while
// keeping the callback's run map private to that sample.
export function createEvalLangfuse(env: NodeJS.ProcessEnv = process.env) {
  const disabled = { callback: () => undefined, shutdown: async () => {} };
  if (env.EVAL_LANGFUSE !== 'true') return disabled;
  const baseUrl = env.LANGFUSE_BASE_URL?.trim().replace(/\/+$/, '');
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey || !baseUrl || !URL.canParse(baseUrl)
    || !['http:', 'https:'].includes(new URL(baseUrl).protocol)) {
    console.warn('Langfuse configuration incomplete or invalid. Continuing with local traces.');
    return disabled;
  }
  try {
    const sdk = new NodeSDK({
      autoDetectResources: false, logRecordProcessors: [], metricReaders: [],
      // Root and Worker spans include long message histories. Even one
      // cold-chain sample can exceed 15 MB when sent in a single batch.
      spanProcessors: [new LangfuseSpanProcessor({
        baseUrl, publicKey, secretKey, mediaUploadEnabled: false, flushAt: 16,
      })],
    });
    sdk.start();
    return {
      callback: (sample: string) => new CallbackHandler({ sessionId: sample }),
      async shutdown() {
        try {
          await awaitAllCallbacks();
          await sdk.shutdown();
        } catch {
          console.warn('Langfuse export did not finish. Local traces are independent.');
        }
      },
    };
  } catch {
    console.warn('Could not start Langfuse. Continuing with local traces.');
    return disabled;
  }
}
