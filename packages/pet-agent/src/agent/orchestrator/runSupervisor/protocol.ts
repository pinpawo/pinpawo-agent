import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

export const supervisorTaskSchema = z.object({
  capability: z.string().trim().min(1).max(200),
  // Plan items are displayed as a task list; the full instructions belong to the briefing.
  objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS).describe('The deliverable of this item in one short sentence, like a task title (ideally under 30 Chinese characters or 15 English words). Background, steps, constraints and delivery requirements go into the briefing when delegating.'),
}).strict();

/** Only classifies state-changing tools for sequential invocation and message identity. */
export function isSupervisorControlTool(name: string): boolean {
  return ['submit_plan', 'review_current', 'adjust_plan', 'delegate_capability'].includes(name);
}

const capabilityWorkSchema = z.object({
  planItemId: z.string().min(1).optional(),
  capability: z.string().min(1),
  task: z.string().min(1),
}).strict();

export const capabilityExecutionSnapshotSchema = capabilityWorkSchema.extend({
  delegationId: z.string().min(1),
  briefing: z.string().refine(text => text.trim().length > 0),
}).strict();

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;

export const capabilityWorkRequestSchema = capabilityWorkSchema.extend({ userRequest: z.string().min(1) });
export type CapabilityWorkRequest = z.infer<typeof capabilityWorkRequestSchema>;

export const delegateCapabilitySchema = z.object({
  briefing: z.string().refine(text => text.trim().length > 0).describe('Execution instructions for the current plan item only. From the user\'s requirements and the deliveries returned so far, state the work to do, reusable conclusions and necessary constraints; do not copy earlier deliveries in full or expand into later tasks.'),
}).strict();

export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;
