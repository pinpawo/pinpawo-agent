import type { RunSupervisorCapabilityDocument } from '../runSupervisor/capabilityDocuments';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import type { CapabilityRoutingManifest } from '../runSupervisor/routingManifest';
import {
  REPLAN_CONTEXT,
  RUN_SUPERVISOR_CONTEXT_PROMPT,
  RUN_SUPERVISOR_SYSTEM_PROMPT,
} from './templates/runSupervisorAgent.prompt';
import { buildCapabilityRoutingManifest } from './capabilityRoutingManifest';
import { escapeXmlAttribute, indentXmlBlock, xmlTextBlock } from '../../../prompts/xml';
import { buildInvocationHintContext } from '../../../prompts/invocationHint';
import { deliveryIndex, visibleReferences, type MainExecution } from '../../messages/evidence';
import { isContextCompactionMessage } from '../messageViews/retention';

function referenceContext(input: RunSupervisorInput, history: readonly MainExecution[]) {
  const summary = input.messages.find(isContextCompactionMessage);
  if (!summary) return [];
  const index = deliveryIndex(history);
  // The item that may need a result can differ from the one that produced it.
  // Do not present its ID as a query filter for the historical source.
  const references = visibleReferences(summary, index).map(({ work_item_id, ...ref }) => ({
    ...ref, related_work_item_id: work_item_id,
  }));
  if (!references.length) return [];
  return [xmlTextBlock('delivery_references', JSON.stringify(references),
    ' source="context_summary" trust="read_only" lookup="query_agent_messages"')];
}

function buildCapabilityContext(
  documents: readonly RunSupervisorCapabilityDocument[],
) {
  return [
    '<capability_context source="supervisor_state" trust="read_only">',
    ...(documents.length > 0
      ? documents.map((document) => indentXmlBlock(xmlTextBlock(
          'capability',
          document.content,
          ` name="${escapeXmlAttribute(document.capabilityName)}"`,
        ), 2))
      : ['  <none />']),
    '</capability_context>',
  ].join('\n');
}

export function buildRunSupervisorAgentSystemPrompt() {
  return RUN_SUPERVISOR_SYSTEM_PROMPT.render({});
}

/** The main conversation carries the request. Add routing facts and an optional external hint. */
export function buildRunSupervisorContextInput(
  input: RunSupervisorInput,
  disclosedCapabilities: readonly RunSupervisorCapabilityDocument[],
  routingManifest: CapabilityRoutingManifest,
  history: readonly MainExecution[],
) {
  const capabilities = RUN_SUPERVISOR_CONTEXT_PROMPT.render({
    routingContext: buildCapabilityRoutingManifest(routingManifest),
    capabilityContext: buildCapabilityContext(disclosedCapabilities),
  });
  return [
    ...(input.hint ? [buildInvocationHintContext(input.hint, 'supervisor')] : []),
    capabilities,
    ...referenceContext(input, history),
    ...(input.replan ? [REPLAN_CONTEXT] : []),
  ].join('\n\n');
}
