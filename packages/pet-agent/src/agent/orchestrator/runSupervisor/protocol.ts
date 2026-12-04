import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

function createWorkItemInputSchema() {
  return z.object({
    capability: z.string().trim().min(1).max(200).describe('The exact name of the Capability selected for this work item.'),
    // Plan items are displayed as a task list; the full instructions belong to the briefing.
    objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS).describe('The expected deliverable in one short sentence, like a task title (ideally under 30 Chinese characters or 15 English words).'),
  }).strict();
}

export const workItemInputSchema = createWorkItemInputSchema();

/** Only classifies state-changing tools for sequential invocation and message identity. */
export function isSupervisorControlTool(name: string): boolean {
  return ['submit_work', 'review_current', 'adjust_plan', 'delegate_capability'].includes(name);
}

export type WorkItemInput = z.infer<typeof workItemInputSchema>;
export const workItemSchema = workItemInputSchema.extend({ id: z.string().min(1) });
export type WorkItem = z.infer<typeof workItemSchema>;

const briefingSchema = z.string().refine(text => text.trim().length > 0)
  .describe('The complete instructions for this execution, including relevant context, remaining work, constraints, and delivery requirements.');

export const delegateCapabilitySchema = workItemInputSchema.extend({ briefing: briefingSchema });
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

// Providers need a top-level object for tool parameters. The source determines
// which parsed fields are required and forwarded to the queue.
export const submitWorkSchema = delegateCapabilitySchema.partial().extend({
  source: z.enum(['plan', 'independent']).describe(
    'Choose "plan" to provide tasks, or "independent" to provide a single capability, objective, and briefing. A successful independent submission replaces the pending independent item.',
  ),
  // Distinct field instances keep each task's fields inline in tool schemas.
  tasks: z.array(createWorkItemInputSchema()).min(1).max(24).optional()
    .describe('Plan items in execution order. Required for source="plan".'),
}).transform(({ source, tasks, capability, objective, briefing }, ctx) => {
  if (source === 'plan' && tasks) {
    return { source, tasks } as const;
  }
  if (source === 'independent' && capability && objective && briefing) {
    return { source, capability, objective, briefing } as const;
  }
  ctx.addIssue({ code: 'custom', message: source === 'plan'
    ? 'Provide tasks for source="plan".'
    : 'Provide capability, objective and briefing for source="independent".' });
  return z.NEVER;
});
export type IndependentWork = WorkItem & { briefing: string };

export const selectedWorkSchema = z.object({
  item: workItemSchema,
  goal: z.string().min(1),
  briefing: briefingSchema,
  origin: z.object({ source: z.enum(['plan', 'independent']) }).strict(),
}).strict();
export type SelectedWork = z.infer<typeof selectedWorkSchema>;

export const capabilityExecutionSnapshotSchema = z.object({
  workItemId: z.string().min(1),
  independent: z.literal(true).optional(),
  delegationId: z.string().min(1),
  capability: z.string().min(1),
  task: z.string().min(1),
  briefing: briefingSchema,
}).strict();

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;
