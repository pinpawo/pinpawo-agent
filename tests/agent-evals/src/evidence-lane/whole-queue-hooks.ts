// Load before the graph, in the isolated recovery eval or its test only.
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerHooks } from 'node:module';

export const wholeQueue = new AsyncLocalStorage<boolean>();

registerHooks({
  resolve(name, context, next) {
    if (name === './supervisorBoundary' && context.parentURL?.endsWith('/orchestrator/messageViews/index.ts')) {
      return { url: new URL('./whole-queue.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
