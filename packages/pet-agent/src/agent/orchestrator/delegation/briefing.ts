import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { randomUUID } from 'node:crypto';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../../messages';
import { indentXmlBlock, xmlTextBlock } from '../../../prompts/xml';

export const DELEGATION_BRIEFING_SOURCE = 'delegation_briefing';

export type DelegationSpec = {
  task: string;
  briefing: string;
};

export function isDelegationBriefingMessage(message: BaseMessage): boolean {
  return getAgentMessageMetadata(message).source === DELEGATION_BRIEFING_SOURCE;
}

function renderDelegationBriefingXml(spec: DelegationSpec): string {
  return [
    '<delegation_briefing role="task_boundary" source="orchestrator">',
    indentXmlBlock(xmlTextBlock('task', spec.task), 2),
    indentXmlBlock(xmlTextBlock('briefing', spec.briefing), 2),
    '</delegation_briefing>',
  ].join('\n');
}

/**
 * Materialize a typed delegation into its model-visible briefing. Stable
 * execution rules stay in the governing prompt; XML contains only invocation
 * data and is never parsed back into runtime state.
 */
export function materializeDelegation(spec: DelegationSpec, id: string = randomUUID()): HumanMessage {
  const message = new HumanMessage({ id, content: renderDelegationBriefingXml(spec) });
  setAgentMessageMetadata(message, { source: DELEGATION_BRIEFING_SOURCE });
  return message;
}
