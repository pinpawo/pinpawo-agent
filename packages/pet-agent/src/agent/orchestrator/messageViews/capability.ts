import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { isSubagentGuardStopMessage } from '../../../subagent/guardStop';
import {
  getAgentMessageMetadata, isMainConversationMessage, modelContextMessages,
  queryAgentMessages, setAgentMessageMetadata, withoutDeliveryReferences, type CapabilityMessageLane,
} from '../../messages';
import type { CapabilityExecutionInput } from '../capabilityExecution/types';
import { materializeDelegation } from '../delegation';
import { selectMessageView } from './selection';

export function selectCapabilityMessages(
  { history, delegation }: Pick<CapabilityExecutionInput, 'history' | 'delegation'>,
  config?: RunnableConfig,
) {
  const briefing = materializeDelegation(delegation, `briefing:${delegation.id}`);
  setAgentMessageMetadata(briefing, { runId: delegation.runId, delegationId: delegation.id });
  const selection = queryAgentMessages(modelContextMessages(history)).main().goals('all').select();
  if (selection.messages.some(message => !message.id?.trim())) {
    throw new Error('Capability history messages must have stable IDs before execution.');
  }
  // Only this run's dispatches stay native in the rendered model input.
  const view = selectMessageView(selection, {
    location: 'capability.input_messages',
    runId: delegation.runId,
    nativeDispatchRunIds: new Set([delegation.runId]),
  }, config);
  const canonicalMessages = selection.messages.filter(isMainConversationMessage).map(withoutDeliveryReferences);
  return { ...view, canonicalMessages, briefing };
}

// The new delegation has not started. A successful summary already replaced
// its covered prefix in the previous branch, while a gap covered nothing.
export function selectWorkerHistory(messages: readonly BaseMessage[], lane: CapabilityMessageLane) {
  return queryAgentMessages(messages).workerHistory(lane).select().messages.filter(message => {
    const meta = getAgentMessageMetadata(message);
    return meta.source !== 'worker_history_gap' && meta.runtimeNotice !== 'subagent_budget'
      && !isSubagentGuardStopMessage(message);
  });
}
