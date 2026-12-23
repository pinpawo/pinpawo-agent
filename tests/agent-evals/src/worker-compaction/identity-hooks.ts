// The only entry point installing hooks is the standalone eval process.
// Load before importing the graph or the model provider.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(name, context, next) {
    const url = context.parentURL;
    // Host and Root must share the same runtime classes and prompt hooks.
    if (name === '@pinpawo/pet-agent' && url?.includes('/services/host/')) {
      return { url: new URL('../../../../packages/pet-agent/src/index.ts', import.meta.url).href, shortCircuit: true };
    }
    if ((url?.endsWith('/subagent/createSubagent.ts') && name === '../prompts/systemPrompt')
      || (url?.endsWith('/orchestrator/prompts/answer.ts') && name === './templates/entryAnswer.prompt')
      || (url?.endsWith('/orchestrator/prompts/runSupervisorAgent.ts') && name === './templates/runSupervisorAgent.prompt')) {
      return { url: new URL('./identity-prompts.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
