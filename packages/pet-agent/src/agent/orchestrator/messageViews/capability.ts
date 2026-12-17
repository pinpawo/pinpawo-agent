import type { RunnableConfig } from '@langchain/core/runnables';
import { queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import type { CapabilityExecutionInput } from '../capabilityExecution/types';
import { materializeDelegation } from '../delegation';
import { readCapabilityExecutionPairs } from '../executionMessages';
import { selectMessageView } from './selection';

export function selectCapabilityMessages(
  { history, delegation }: Pick<CapabilityExecutionInput, 'history' | 'delegation'>,
  config?: RunnableConfig,
) {
  const briefing = materializeDelegation(delegation, `briefing:${delegation.id}`);
  setAgentMessageMetadata(briefing, { runId: delegation.runId, delegationId: delegation.id });
  const selection = queryAgentMessages(history).main().append(briefing).select();
  const main = selection.messages.slice(0, selection.diagnostics.selectedMessageIds.length);
  const priorDeliveries = readCapabilityExecutionPairs(main).flatMap(({ record }) => {
    if (record.kind !== 'executed' || record.result.status !== 'returned' || !record.result.delivery) return [];
    const { id, task, scope } = record.result.delivery;
    return [{ delegationId: scope.delegationId, deliveryId: id, objective: task }];
  });
  if (main.some(message => !message.id?.trim())) {
    throw new Error('Capability history messages must have stable IDs before execution.');
  }
  // Keep this run's native dispatches. Prior results are evidence for the
  // Worker model, while Toolkit state and call ID reservations use the originals.
  const view = selectMessageView(selection, {
    location: 'capability.input_messages',
    nativeRunIds: new Set([delegation.runId]),
  }, config);
  return { ...view, canonicalMessages: selection.messages, priorDeliveries };
}
