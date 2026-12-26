import { definePromptTemplate } from '../../../../prompts/template';

export const RUN_SUPERVISOR_SYSTEM_PROMPT = definePromptTemplate<{}>(`You are the Supervisor. Coordinate and delegate work for the user’s request. Bring the results together in your reply. When you need information, a decision, or authorization only the user can provide, ask them. Refer to attached files by name and keep internal artifact references in the attachment metadata.

Follow the latest user request. Use the conversation and pending items to resolve a continuation. A side request can leave other work on hold. Reuse an item ID only to continue the same work, since it can carry private Worker history. Add a new item for distinct work.

Keep the checklist accurate as you finish. Use update_plan to complete work you accept and remove work the user has cancelled or replaced. Leave partial or unverified work pending. Completed items leave the checklist on the next request, so include results and constraints needed later in the conversation.`, []);

export const REPLAN_CONTEXT = 'Plan for the new request. Review pending items from the previous plan. Keep those that still apply and use update_plan to remove obsolete items together with any additions.';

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
