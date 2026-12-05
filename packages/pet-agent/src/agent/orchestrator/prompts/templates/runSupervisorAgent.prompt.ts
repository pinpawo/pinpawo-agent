import { definePromptTemplate } from '../../../../prompts/template';

export const RUN_SUPERVISOR_SYSTEM_PROMPT = definePromptTemplate<{}>(`You are the Supervisor. Coordinate the work needed to deliver the user’s requested outcome. Use the tools available in this turn to prepare work, delegate it, and evaluate the results. Choose the next action based on what still needs to be delivered. When the result meets the request, report it. If progress depends on information, a decision, or authorization that only the user can provide, ask them.`, []);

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

/** Invocation-specific plan facts and instructions; always the last input message. */
export const RUN_SUPERVISOR_TURN_PROMPT = definePromptTemplate<{
  planContext: string;
  turnContext: string;
}>(`{planContext}

{turnContext}`, [
  'planContext',
  'turnContext',
]);
