import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

// Install before any import of createSubagent. Only this eval process resolves
// the experiment adapters. The original factories still decide budget and ownership.
process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/subagent/createSubagent.ts') && name === './prompts/templates/governing.prompt') {
      return { url: new URL('./worker-baseline.ts', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/subagent/createSubagent.ts') && name === '../prompts/systemPrompt') {
      return { url: new URL('./worker-view-adapter.ts', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/subagent/createSubagent.ts') && name === './budgetMiddleware') {
      return { url: new URL('./budget.ts', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/runtime/executeSelectedWork.ts') && name === '../capabilityExecution') {
      return { url: new URL('./carry.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { main } = await import('./run');
  await main();
}
