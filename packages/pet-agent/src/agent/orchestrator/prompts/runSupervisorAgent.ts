import type { RunSupervisorCapabilityDocument } from '../runSupervisor/capabilityDocuments';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import type { CapabilityRoutingManifest } from '../runSupervisor/routingManifest';
import {
  RUN_SUPERVISOR_CONTEXT_PROMPT,
  RUN_SUPERVISOR_REVIEW_GUIDANCE,
  RUN_SUPERVISOR_SYSTEM_PROMPT,
} from './templates/runSupervisorAgent.prompt';
import { buildEntryResolvedGoalContext } from './context';
import { planGoal } from '../runSupervisor/state';
import { buildCapabilityRoutingManifest } from './capabilityRoutingManifest';
import { escapeXmlAttribute, indentXmlBlock, xmlTextBlock } from '../../../prompts/xml';
import { buildInvocationHintContext } from '../../../prompts/invocationHint';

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

export function buildRunSupervisorAgentSystemPrompt(reviewPlanDelivery = false) {
  const base = RUN_SUPERVISOR_SYSTEM_PROMPT.render({});
  return reviewPlanDelivery ? `${base}\n\n${RUN_SUPERVISOR_REVIEW_GUIDANCE}` : base;
}

/** Facts stable for the run: the request, the routing manifest and disclosed documents. */
export function buildRunSupervisorContextInput(
  input: RunSupervisorInput,
  disclosedCapabilities: readonly RunSupervisorCapabilityDocument[],
  routingManifest: CapabilityRoutingManifest,
) {
  const resolvedGoal = input.work === 'once' || input.mode === 'entry' ? input.userRequest : planGoal(input);
  return RUN_SUPERVISOR_CONTEXT_PROMPT.render({
    userRequest: [buildEntryResolvedGoalContext(resolvedGoal),
      ...(input.mode === 'entry' && input.work === 'once' ? ['Prepare one independent work item for this request.'] : []),
      ...(input.mode === 'boundary' && input.work === 'once' ? ['Use the original user message to decide whether the independent result is enough. Report what the evidence supports and explain any limitations. Follow up only on missing facts needed to answer that request.'] : []),
      ...(input.hint ? [buildInvocationHintContext(input.hint, 'supervisor')] : []),
    ].join('\n\n'),
    routingContext: buildCapabilityRoutingManifest(routingManifest),
    capabilityContext: buildCapabilityContext(disclosedCapabilities),
  });
}
