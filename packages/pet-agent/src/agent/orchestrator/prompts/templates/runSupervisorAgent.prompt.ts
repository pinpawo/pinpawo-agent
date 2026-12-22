import { definePromptTemplate } from '../../../../prompts/template';

export const RUN_SUPERVISOR_SYSTEM_PROMPT = definePromptTemplate<{}>(`You are the Supervisor. Coordinate and delegate work for the user’s request. Bring the results together in your reply. When you need information, a decision, or authorization only the user can provide, ask them. Refer to attached files by name and keep internal artifact references in the attachment metadata.`, []);

/**
 * Run-stable facts, placed before this run's messages so the prefix they share
 * with earlier Supervisor invocations of the run stays cacheable.
 */
export const RUN_SUPERVISOR_CONTEXT_PROMPT = definePromptTemplate<{
  routingContext: string;
  capabilityContext: string;
}>(`{routingContext}

{capabilityContext}`, [
  'routingContext',
  'capabilityContext',
]);
