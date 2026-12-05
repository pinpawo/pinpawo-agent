import type { RunSupervisorCapabilityDocument } from '../runSupervisor/capabilityDocuments';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import type { CapabilityRoutingManifest } from '../runSupervisor/routingManifest';
import {
  RUN_SUPERVISOR_CONTEXT_PROMPT,
  RUN_SUPERVISOR_SYSTEM_PROMPT,
  RUN_SUPERVISOR_TURN_PROMPT,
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

function buildSupervisionBoundary(input: RunSupervisorInput) {
  return xmlTextBlock('supervisor_plan', JSON.stringify(input.state));
}

export function buildRunSupervisorAgentSystemPrompt() {
  return RUN_SUPERVISOR_SYSTEM_PROMPT.render({});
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
      ...(input.hint ? [buildInvocationHintContext(input.hint, 'supervisor')] : []),
    ].join('\n\n'),
    routingContext: buildCapabilityRoutingManifest(routingManifest),
    capabilityContext: buildCapabilityContext(disclosedCapabilities),
  });
}

/** Facts and instructions for this invocation only. */
export function buildRunSupervisorTurnInput(input: RunSupervisorInput) {
  if (input.work === 'once') return xmlTextBlock('invocation', input.mode === 'boundary'
    ? 'The latest result is for independent work.'
    : 'Consider one independent task for this request.');
  const turnContext = xmlTextBlock('invocation', input.mode === 'entry'
    ? 'Prefer a plan when the work needs separately accepted items.'
    : 'Use the active plan to track progress.');
  // Entry always starts from an empty plan (plan_request clears it), so only a
  // boundary has plan facts to show.
  return RUN_SUPERVISOR_TURN_PROMPT.render({
    planContext: input.mode === 'entry' ? '' : buildSupervisionBoundary(input),
    turnContext,
  }).trim();
}
