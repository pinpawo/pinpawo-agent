import { ToolMessage } from '@langchain/core/messages';
import { queryAgentMessages } from '../../messages';
import type { OrchestratorStateType } from '../state';
import type { RunSupervisorInput } from './runner';
import { hasPendingWork, initialWorkQueue } from './state';

export function buildRunSupervisorInput(params: {
  root: OrchestratorStateType;
  catalog: RunSupervisorInput['catalog'];
  capabilityDisclosure: RunSupervisorInput['capabilityDisclosure'];
  hint?: RunSupervisorInput['hint'];
  mode: RunSupervisorInput['mode'];
}): RunSupervisorInput {
  const { root, catalog, capabilityDisclosure, mode } = params;
  // Only the accepted handoff of this run can request a new plan. Never
  // replay that instruction at a Worker return or after a failed route.
  const receipt = mode === 'entry' && hasPendingWork(root.workQueue)
    ? queryAgentMessages(root.messages).entryRouting(root.runId).select().messages.at(-1)
    : undefined;
  return {
    mode,
    ...(ToolMessage.isInstance(receipt) && receipt.status !== 'error' && receipt.name === 'plan_request'
      && { replan: true }),
    inputId: `${mode}:${root.runId}:${root.runIterationCount}`,
    runId: root.runId,
    ...(params.hint === undefined ? {} : { hint: params.hint }),
    workQueue: root.workQueue ?? initialWorkQueue(root.runId),
    messages: root.messages, catalog, capabilityDisclosure,
  };
}
