import type { RunnableConfig } from '@langchain/core/runnables';
import { SUPERVISOR_LANE, getAgentMessageLane, getAgentMessageRunId, modelContextMessages, queryAgentMessages } from '../../messages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { previousSupervisorWork } from './retention';
import { selectMessageView } from './selection';

export function selectSupervisorEntryMessages({ messages, runId }: RunSupervisorInput, config?: RunnableConfig) {
  const history = previousSupervisorWork(messages, runId);
  let query = queryAgentMessages(modelContextMessages(messages)).main().supervisor(runId).goals({ runId });
  for (const prior of history.runIds) query = query.supervisor(prior);
  return selectMessageView(query.select(), {
    location: 'supervisor.entry',
    runId,
    nativeRunIds: new Set([runId, ...history.runIds]),
    exclude: message => getAgentMessageLane(message) === SUPERVISOR_LANE
      && getAgentMessageRunId(message) !== runId && !history.controls.has(message)
      ? 'supervisor_control_not_replayed' : undefined,
  }, config);
}
