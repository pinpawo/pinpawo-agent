// Scope substitutions to a disposable eval process. Never edit or copy production sources.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const arm = process.argv[2];
const experimental = arm !== 'production' && arm !== 'stock';
const local = (path: string) => ({ url: new URL(path, import.meta.url).href, shortCircuit: true });
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  registerHooks({
    resolve(name, context, next) {
      const parent = context.parentURL ?? '';
      if (name === '@pinpawo/pet-agent') {
        if (experimental && parent.endsWith('/agentGraphService.ts')) return local('./bridge.ts');
        return local('../../../../packages/pet-agent/src/index.ts');
      }
      if (!experimental) return next(name, context);
      if (parent.endsWith('/interrupt/settleAbortedRun.ts') && name === './readPendingInterrupt') {
        return local('./batch.ts');
      }
      if (arm === 'native') {
        if (parent.endsWith('/subagentDispatch.ts') && name === './toolkitReviewMiddleware') return local('./native.ts');
        if (parent.endsWith('/runtime/graph.ts') && name === '../interrupt/readPendingInterrupt') return local('./batch.ts');
      }
      if (arm === 'blind' && parent.endsWith('/subagent/continuation.ts') && name === '../agent/orchestrator/messageViews') {
        return local('./blind.ts');
      }
      if (arm === 'raw' && parent.endsWith('/runtime/graph.ts') && name === './parallelDelegations') {
        return local('./raw.ts');
      }
      return next(name, context);
    },
  });
  const { run } = process.argv[7] === 'continuity' ? await import('./continuity-turn') : await import('./turn');
  await run();
}
