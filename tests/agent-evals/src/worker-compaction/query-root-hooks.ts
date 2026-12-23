import { registerHooks } from 'node:module';

registerHooks({
  resolve(name, context, next) {
    if (name === '@pinpawo/pet-agent' && context.parentURL?.includes('/services/host/')) {
      return { url: new URL('../../../../packages/pet-agent/src/index.ts', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/runSupervisor/agent.ts') && name === './tools/delegateCapabilityTool') {
      return { url: new URL('./query-root-tools.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
