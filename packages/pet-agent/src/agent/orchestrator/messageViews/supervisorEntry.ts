import type { RunnableConfig } from '@langchain/core/runnables';
import { SUPERVISOR_LANE, getAgentMessageLane, getAgentMessageRunId, modelContextMessages, queryAgentMessages } from '../../messages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { previousSupervisorWork } from './retention';
import { selectMessageView } from './selection';
import { supervisorEvidence } from './supervisorEvidence';

export function selectSupervisorEntryMessages(input: RunSupervisorInput, config?: RunnableConfig) {
  const { messages, runId } = input;
  const history = previousSupervisorWork(messages, runId);
  let query = queryAgentMessages(modelContextMessages(messages)).main().supervisor(runId).goals({ runId });
  for (const prior of history.runIds) query = query.supervisor(prior);
  const nativeRunIds = new Set([runId, ...history.runIds]);
  return selectMessageView(query.evidence(supervisorEvidence(input, nativeRunIds)).select(), {
    location: 'supervisor.entry',
    runId,
    nativeRunIds,
    exclude: message => getAgentMessageLane(message) === SUPERVISOR_LANE
      && getAgentMessageRunId(message) !== runId && !history.controls.has(message)
      ? 'supervisor_control_not_replayed' : undefined,
  }, config);
}
