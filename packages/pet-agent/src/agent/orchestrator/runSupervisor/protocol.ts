import { z } from 'zod';

export const MAX_OBJECTIVE_CHARS = 120;

function createWorkItemInputSchema(normalizeText = true) {
  const itemText = normalizeText ? z.string().trim() : z.string();
  return z.object({
    capability: itemText.min(1).max(200).describe('The exact name of the Capability selected for this work item.'),
    // Plan items are displayed as a task list; the full instructions belong to the briefing.
    objective: itemText.min(1).max(MAX_OBJECTIVE_CHARS).describe('State the verifiable deliverable as a one-sentence task title (ideally under 30 Chinese characters or 15 English words).'),
  }).strict();
}

export const workItemInputSchema = createWorkItemInputSchema();

/** Only classifies state-changing tools for sequential invocation and message identity. */
export function isSupervisorControlTool(name: string): boolean {
  return ['submit_work', 'adjust_plan', 'review_current', 'delegate_capability'].includes(name);
}

export type WorkItemInput = z.infer<typeof workItemInputSchema>;
const confirmedWorkItemFields = createWorkItemInputSchema(false);
export const workItemSchema = confirmedWorkItemFields.extend({
  objective: confirmedWorkItemFields.shape.objective.describe('Copy the confirmed objective verbatim.'),
  id: z.string().min(1).describe('Copy the ID of the confirmed work item.'),
});
export type WorkItem = z.infer<typeof workItemSchema>;

const briefingSchema = z.string().refine(text => text.trim().length > 0)
  .describe('Context, key constraints, and acceptance requirements needed for this execution.');
const executionBriefingSchema = briefingSchema.or(z.literal(''));

export const adjustPlanSchema = z.object({
  tasks: z.array(createWorkItemInputSchema()).min(1).max(24)
    .describe('The revised remaining items in execution order. Completed items are retained.'),
  reason: z.string().trim().min(1).max(2_000)
    .describe('The execution evidence or user requirement that justifies the change.'),
  currentTask: z.enum(['keep', 'replace'])
    .describe('Use "keep" to retain the current item, its Capability, and its deliveries. List its revised objective first. Use "replace" to start a new item with its own acceptance evidence.'),
  adjustedGoal: z.string().trim().min(1).max(4_000).optional()
    .describe('An updated acceptance target within the authorized goal. Omit to keep the existing target.'),
}).strict();
export type AdjustPlanArgs = z.infer<typeof adjustPlanSchema>;

// Providers need a top-level object for tool parameters. The source determines
// which parsed fields are required and forwarded to the queue.
export const submitWorkSchema = workItemInputSchema.extend({ briefing: briefingSchema }).partial().extend({
  source: z.enum(['plan', 'independent']).describe(
    'Choose "plan" to provide tasks, or "independent" to provide a single capability, objective, and briefing. A successful independent submission replaces the pending independent item.',
  ),
  // Distinct field instances keep each task's fields inline in tool schemas.
  tasks: z.array(createWorkItemInputSchema()).min(1).max(24).optional()
    .describe('Items for the new plan in execution order. Required for source="plan".'),
}).transform(({ source, tasks, capability, objective, briefing }, ctx) => {
  if (source === 'plan' && tasks) {
    return { source, tasks } as const;
  }
  if (source === 'plan') {
    ctx.addIssue({ code: 'custom', message: 'Provide tasks for source="plan".' });
    return z.NEVER;
  }
  if (!capability || !objective || !briefing) {
    ctx.addIssue({ code: 'custom', message: 'Provide capability, objective and briefing for source="independent".' });
    return z.NEVER;
  }
  return { source, capability, objective, briefing } as const;
});
export type SubmitWorkArgs = z.infer<typeof submitWorkSchema>;
export type IndependentWork = WorkItem & { briefing: string };

export const delegateCapabilitySchema = z.object({
  briefing: briefingSchema.optional()
    .describe('Additional execution context for the current plan item. Independent work uses its confirmed briefing.'),
}).strict();
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

export const selectedWorkSchema = z.object({
  item: workItemSchema,
  briefing: executionBriefingSchema,
  goal: z.string().min(1),
  origin: z.object({ source: z.enum(['plan', 'independent']) }).strict(),
}).strict();
export type SelectedWork = z.infer<typeof selectedWorkSchema>;

export const pendingDelegationSchema = selectedWorkSchema.extend({
  runId: z.string().min(1), taskId: z.string().min(1), toolCallId: z.string().min(1),
});
export type PendingDelegation = z.infer<typeof pendingDelegationSchema>;

export const legacyDelegationArgsSchema = selectedWorkSchema.pick({ item: true }).extend({ briefing: briefingSchema });
export const legacySelectedWorkSchema = selectedWorkSchema.extend({ briefing: briefingSchema });

/** The oldest accepted native calls carried the entire trusted handoff in their args. */
export function readLegacySelectedWork(args: unknown) {
  return legacySelectedWorkSchema.safeParse(args).data;
}

export const capabilityExecutionSnapshotSchema = z.object({
  workItemId: z.string().min(1),
  independent: z.literal(true).optional(),
  delegationId: z.string().min(1),
  capability: z.string().min(1),
  task: z.string().min(1),
  briefing: executionBriefingSchema,
}).strict();

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;
