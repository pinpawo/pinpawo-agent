import { HumanMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { escapeXmlAttribute, xmlTextBlock } from '../../../prompts/xml';
import { readPublishedNotes } from '../../messages/evidence';
import {
  getAgentMessageMetadata, isMainConversationMessage, modelContextMessages,
  queryAgentMessages, setAgentMessageMetadata, withoutDeliveryReferences,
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

// Use the original evidence lane even when its corresponding main receipts
// have left the model view. Only complete Note batches are historical inputs.
export function withWorkerEvidence(
  briefing: HumanMessage, { history, delegation, capability }: CapabilityExecutionInput, threadId: string | null,
) {
  if (!threadId || !delegation.workItemId) return briefing;
  const notes = readPublishedNotes(history, message => {
    const meta = getAgentMessageMetadata(message);
    return meta.threadId === threadId && meta.workItemId === delegation.workItemId
      && meta.capability === capability.capability.name && meta.delegationId !== delegation.id;
  });
  if (!notes.length) return briefing;

  const evidence = [
    '<worker_evidence source="same_work_item" origin="previous_delegations" role="data" trust="read_only">',
    ...notes.flatMap(({ message, results }) => [
      '<batch>',
      xmlTextBlock('note', message.content),
      ...message.tool_calls.map(call => xmlTextBlock('call', JSON.stringify(call.args) ?? 'null',
        ` id="${escapeXmlAttribute(call.id)}" name="${escapeXmlAttribute(call.name)}"`)),
      ...results.map(result => xmlTextBlock('result', result.content,
        ` id="${escapeXmlAttribute(result.tool_call_id)}"`
        + (result.name ? ` name="${escapeXmlAttribute(result.name)}"` : '')
        + (result.status ? ` status="${escapeXmlAttribute(result.status)}"` : ''))),
      '</batch>',
    ]),
    '</worker_evidence>',
  ].join('\n');
  return new HumanMessage({ ...briefing, content: briefing.text + '\n\n' + evidence });
}
