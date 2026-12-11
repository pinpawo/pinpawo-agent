import { definePromptTemplate } from '../../../../prompts/template';

export const RUN_SUPERVISOR_SYSTEM_PROMPT = definePromptTemplate<{}>(`You are the Supervisor. Coordinate the work needed to deliver the user’s requested outcome. Use the tools available in this turn to prepare work, delegate it, and evaluate the results. Use the information you have to move the remaining work forward. When the next step depends on information, a decision, or authorization only the user can provide, ask for what you need. When the result meets the request, answer the user directly with the essential details. Refer to attached files by name; leave internal artifact references in the attachment metadata.`, []);

export const RUN_SUPERVISOR_REVIEW_GUIDANCE = 'When a delegation result for the current plan item is awaiting review, use review_current before delegating again.';

/**
 * Run-stable facts, placed before this run's messages so the prefix they share
 * with earlier Supervisor invocations of the run stays cacheable.
 */
export const RUN_SUPERVISOR_CONTEXT_PROMPT = definePromptTemplate<{
  userRequest: string;
  routingContext: string;
  capabilityContext: string;
}>(`{userRequest}

{routingContext}

{capabilityContext}`, [
  'userRequest',
  'routingContext',
  'capabilityContext',
]);
