import { registerHooks } from 'node:module';

// Load before importing the graph. Only these two constructors receive the
// eval middleware. All other LangChain imports resolve normally.
registerHooks({
  resolve(name, context, next) {
    const parent = context.parentURL ?? '';
    if (name === '@pinpawo/pet-agent' && parent.includes('/services/host/')) {
      return { url: new URL('../../../../packages/pet-agent/src/index.ts', import.meta.url).href, shortCircuit: true };
    }
    if (name === 'langchain' && (parent.endsWith('/runSupervisor/agent.ts') || parent.endsWith('/subagent/createSubagent.ts'))) {
      return { url: new URL('./publication-tools.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
