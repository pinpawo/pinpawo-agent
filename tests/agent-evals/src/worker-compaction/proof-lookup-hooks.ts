// Install before importing the graph, only in this eval process.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/runSupervisor/agent.ts') && name === './tools/delegateCapabilityTool') {
      return { url: new URL('./proof-lookup.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
