import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

function createWorkItemInputSchema() {
  return z.object({
    capability: z.string().trim().min(1).max(200),
    // Plan items are displayed as a task list; the full instructions belong to the briefing.
    objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS).describe('The deliverable of this item in one short sentence, like a task title (ideally under 30 Chinese characters or 15 English words). Put background, steps, constraints and delivery requirements in the briefing.'),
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
  .describe('Instructions for this item: reusable conclusions, remaining work and constraints.');

export const delegateCapabilitySchema = workItemInputSchema.extend({ briefing: briefingSchema });
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

// Use distinct field instances so provider tool schemas inline the task fields.
const planTasksSchema = z.array(createWorkItemInputSchema()).min(1).max(24);
const planSubmission = z.object({ source: z.literal('plan'), tasks: planTasksSchema }).strict();
const independentSubmission = delegateCapabilitySchema.extend({ source: z.literal('independent') });

// Providers need a top-level object for tool parameters. Validate the exact
// source-specific payload before the tool can write either queue.
export const submitWorkSchema = delegateCapabilitySchema.partial().extend({
  source: z.enum(['plan', 'independent']),
  tasks: planTasksSchema.optional(),
}).transform((args, ctx) => {
  const branch = args.source === 'plan' ? planSubmission : independentSubmission;
  const parsed = branch.safeParse(args);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) ctx.addIssue(issue);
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
  briefing: z.string().refine(text => text.trim().length > 0),
}).strict();

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;
