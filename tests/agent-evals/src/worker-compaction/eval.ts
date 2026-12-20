import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

// Install before any import of createSubagent. Only this eval process resolves
// its budget factory differently; the original factory still decides when to stop.
process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/subagent/createSubagent.ts') && name === './budgetMiddleware') {
      return { url: new URL('./budget.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { main } = await import('./run');
  await main();
}
