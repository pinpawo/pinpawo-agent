// Negative control. Keep the saved Worker history and the current delegation
// intact, withholding earlier private evidence only at model input.
import type { prepareWorkerMessages as native } from '../../../../packages/pet-agent/src/subagent/workerHistory';

export { initialToolkitState } from '../../../../packages/pet-agent/src/subagent/workerHistory';

export async function prepareWorkerMessages(...[input, previous]: Parameters<typeof native>) {
  const { modelHistory, briefing } = input.delegation!;
  return { messages: [...modelHistory, briefing], deferred: previous };
}
