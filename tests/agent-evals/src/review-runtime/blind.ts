// Negative control. Leave the current invocation, briefing and main history
// untouched, withholding only the previous Worker evidence at model input.
import { selectWorkerMessages as select } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews';

export * from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews';
export const selectWorkerMessages: typeof select = (...args) => ({ ...select(...args), priorEvidence: [] });
