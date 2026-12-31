import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { isSubagentGuardStopMessage } from '../../../subagent/guardStop';
import {
  getAgentMessageMetadata, isMainConversationMessage, modelContextMessages, queryAgentMessages, setAgentMessageMetadata,
  withoutDeliveryReferences, type DelegationMessageScope,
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
  // Keep this run's native dispatches. Prior results are evidence for the
  // Worker model, while Toolkit state and call ID reservations use the originals.
  const view = selectMessageView(selection, {
    location: 'capability.input_messages',
    runId: delegation.runId,
    nativeDispatchRunIds: new Set([delegation.runId]),
  }, config);
  const canonicalMessages = selection.messages.filter(isMainConversationMessage).map(withoutDeliveryReferences);
  return { ...view, canonicalMessages, briefing };
}

export function isWorkerHistoryNote(message: BaseMessage) {
  const metadata = getAgentMessageMetadata(message);
  return HumanMessage.isInstance(message) && metadata.synthetic === true
    && (metadata.source === 'worker_summary' || metadata.source === 'worker_history_gap');
}

/** Only the work item's own child checkpoint can supply these messages. */
export function selectWorkerHistory(inherited: readonly BaseMessage[], scope: DelegationMessageScope) {
  const history = queryAgentMessages(inherited).workerHistory(scope.lane).select().messages.filter(message => {
    const meta = getAgentMessageMetadata(message);
    // A failed attempt may disclose a gap to its own Worker. A later delegation
    // can retry from the original facts, including any subsequent writes.
    if (isWorkerHistoryNote(message)) return !!message.text.trim()
      && (meta.source === 'worker_summary' || meta.delegationId === scope.delegationId);
    return !isSubagentGuardStopMessage(message) && meta.runtimeNotice !== 'subagent_budget';
  });
  // A summary covers the prefix before it. Later tool results, including
  // those written before an interruption, are still first-hand evidence.
  let start = history.length - 1;
  while (start > 0 && !isWorkerHistoryNote(history[start])) start--;
  return history.slice(start);
}

export function selectWorkerMessages(
  inherited: readonly BaseMessage[], added: readonly BaseMessage[], scope: DelegationMessageScope,
) {
  return {
    priorEvidence: selectWorkerHistory(inherited, scope),
    current: queryAgentMessages(added).delegation(scope).select().messages,
  };
}
