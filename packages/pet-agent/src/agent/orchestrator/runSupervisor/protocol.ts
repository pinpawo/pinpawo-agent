import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

export const supervisorTaskSchema = z.object({
  capability: z.string().trim().min(1).max(200),
  // Plan items are displayed as a task list; the full instructions belong to the briefing.
  objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS).describe('The deliverable of this item in one short sentence, like a task title (ideally under 30 Chinese characters or 15 English words). Background, steps, constraints and delivery requirements go into the briefing when delegating.'),
}).strict();

/** Only classifies state-changing tools for sequential invocation and message identity. */
export function isSupervisorControlTool(name: string): boolean {
  return ['submit_plan', 'submit_work', 'review_current', 'adjust_plan', 'delegate_capability'].includes(name);
}

export type WorkItem = z.infer<typeof supervisorTaskSchema>;

const queueSelectionSchema = z.object({
  source: z.enum(['plan', 'independent']),
  index: z.number().int().nonnegative(),
}).strict();
export type QueueSelection = z.infer<typeof queueSelectionSchema>;

export const delegateCapabilitySchema = z.object({
  selection: queueSelectionSchema,
  briefing: z.string().refine(text => text.trim().length > 0).describe('Instructions for this item: reusable conclusions, remaining work and constraints.'),
}).strict();
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

/** Model-facing indexes always refer to positions in the full source queue. */
export function workQueueView<T extends WorkItem>(source: QueueSelection['source'], items: readonly T[]) {
  return { source, items: items.map((item, index) => ({ ...item, index })) };
}

export const selectedWorkSchema = z.object({
  item: supervisorTaskSchema,
  goal: z.string().min(1),
  briefing: z.string().min(1),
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
