import type { BaseMessage } from '@langchain/core/messages';
import { SUPERVISOR_LANE, getAgentMessageLane, getAgentMessageRunId } from '../../messages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { previousSupervisorWork } from './retention';

/** Replay only the successful controls that explain the selected examples. */
export function supervisorEntryExamples({ messages, runId }: RunSupervisorInput) {
  const { exampleRunIds, controls } = previousSupervisorWork(messages, runId);
  return {
    exampleRunIds,
    exclude: (message: BaseMessage) => getAgentMessageLane(message) === SUPERVISOR_LANE
      && getAgentMessageRunId(message) !== runId && !controls.has(message)
      ? 'supervisor_control_not_replayed' as const : undefined,
  };
}
