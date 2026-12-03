import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

export const workItemSchema = z.object({
  capability: z.string().trim().min(1).max(200),
  // Plan items are displayed as a task list; the full instructions belong to the briefing.
  objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS).describe('The deliverable of this item in one short sentence, like a task title (ideally under 30 Chinese characters or 15 English words). Put background, steps, constraints and delivery requirements in the briefing.'),
}).strict();

/** Only classifies state-changing tools for sequential invocation and message identity. */
export function isSupervisorControlTool(name: string): boolean {
  return ['submit_plan', 'submit_work', 'review_current', 'adjust_plan', 'delegate_capability'].includes(name);
}

export type WorkItem = z.infer<typeof workItemSchema>;

const briefingSchema = z.string().refine(text => text.trim().length > 0)
  .describe('Instructions for this item: reusable conclusions, remaining work and constraints.');

export const delegateCapabilitySchema = z.object({
  briefing: briefingSchema,
}).strict();
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

export const delegateOnceCapabilitySchema = z.object({}).strict();

export const submitWorkSchema = workItemSchema.extend({ briefing: briefingSchema });
export type IndependentWork = z.infer<typeof submitWorkSchema>;

export const selectedWorkSchema = z.object({
  item: workItemSchema,
  goal: z.string().min(1),
  briefing: briefingSchema,
  origin: z.discriminatedUnion('source', [
    z.object({ source: z.literal('plan'), planItemId: z.string().min(1) }).strict(),
    z.object({ source: z.literal('independent') }).strict(),
  ]),
}).strict();
export type SelectedWork = z.infer<typeof selectedWorkSchema>;

export const capabilityExecutionSnapshotSchema = z.object({
  planItemId: z.string().min(1).optional(),
  independent: z.literal(true).optional(),
  delegationId: z.string().min(1),
  capability: z.string().min(1),
  task: z.string().min(1),
  briefing: z.string().refine(text => text.trim().length > 0),
}).strict().refine(work => work.independent === true ? work.planItemId === undefined : work.planItemId !== undefined);

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;
