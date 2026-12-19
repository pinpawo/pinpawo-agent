import { z } from 'zod';
import { workItemInputSchema } from '../../workQueue/queue';
import { delegateCapabilitySchema } from '../../workQueue/tools';

export { MAX_OBJECTIVE_CHARS, workItemInputSchema } from '../../workQueue/queue';
export { delegateCapabilitySchema };
export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;
export type WorkItemInput = z.infer<typeof workItemInputSchema>;

export function isSupervisorControlTool(name: string): boolean {
  return name === 'update_plan' || name === 'delegate_capability';
}

export const workItemSchema = workItemInputSchema.extend({ id: z.string().min(1) });
export type WorkItem = z.infer<typeof workItemSchema>;

export const selectedWorkSchema = z.object({
  item: workItemSchema,
  briefing: z.string(),
  goal: z.string().min(1),
}).strict();
export type SelectedWork = z.infer<typeof selectedWorkSchema>;

export const pendingDelegationSchema = selectedWorkSchema.extend({
  runId: z.string().min(1), toolCallId: z.string().min(1),
});
export type PendingDelegation = z.infer<typeof pendingDelegationSchema>;

export const capabilityExecutionSnapshotSchema = z.object({
  workItemId: z.string().min(1),
  delegationId: z.string().min(1),
  capability: z.string().min(1),
  task: z.string().min(1),
  briefing: z.string(),
}).strict();

export type CapabilityExecutionInput = z.infer<typeof capabilityExecutionSnapshotSchema>;
