import './eval';
import { registerHooks } from 'node:module';

// Only this eval process resolves the Supervisor's two prompt builders here.
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/runSupervisor/agent.ts') && name === '../prompts/runSupervisorAgent') {
      return { url: new URL('./recheck-prompts.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
