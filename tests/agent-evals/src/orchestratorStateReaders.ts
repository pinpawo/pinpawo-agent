import { z } from 'zod';
import type { OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { workQueueSnapshotSchema, type WorkQueueSnapshot } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readCapabilityCall } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testingExecution';

export type EvalOrchestratorStateSnapshot = Partial<OrchestratorStateType> & Record<string, unknown>;

// The Studio judge and saved Boundary trajectories consume this report format.
export const reportedPlanSchema = z.object({
  runId: z.string().nullable(),
  idPrefix: workQueueSnapshotSchema.shape.idPrefix.optional(),
  nextSerial: workQueueSnapshotSchema.shape.nextSerial,
  plan: workQueueSnapshotSchema.shape.items,
}).strict();
export type ReportedPlan = z.infer<typeof reportedPlanSchema>;

export function reportPlan(workQueue: WorkQueueSnapshot | null, runId: string | null): ReportedPlan {
  if (!workQueue) return { runId: null, plan: [] };
  const { items, ...ids } = workQueue;
  return { runId, ...ids, plan: items };
}

export function readPendingDelegation(result: EvalOrchestratorStateSnapshot) {
  if (!result.messages || !result.runId || result.runIterationCount === undefined) return null;
  try {
    const call = readCapabilityCall({ messages: result.messages, runId: result.runId,
      runIterationCount: result.runIterationCount, runPendingDelegation: result.runPendingDelegation });
    return { id: call.delegationId, lane: `capability:${call.capability}` as const, task: call.task,
      contextSummary: call.briefing };
  } catch { return null; }
}
export function routeModeFromResult(result: EvalOrchestratorStateSnapshot): 'answer' | 'capability' {
  return readPendingDelegation(result) ? 'capability' : 'answer';
}
export function activeCapabilityFromResult(result: EvalOrchestratorStateSnapshot): string | null {
  return readPendingDelegation(result)?.lane.slice('capability:'.length) ?? null;
}

/** Derived reporting views only; never checkpoint these as additional scheduling state. */
export function readRunDelegationSummaries(result: EvalOrchestratorStateSnapshot) {
  const parsed = workQueueSnapshotSchema.safeParse(result.workQueue);
  if (!parsed.success) return [];
  const tasks = new Map(parsed.data.items.map(task => [task.id, task]));
  const executions = readCapabilityExecutions(result.messages ?? []).filter(row => row.metadata.runId === result.runId);
  const last = new Map(executions.map(row => [row.execution.workItemId, row]));
  return executions.flatMap(latest => {
    const task = tasks.get(latest.execution.workItemId);
    if (!task || last.get(task.id) !== latest) return [];
    const delivery = latest.result?.delivery;
    return [{ id: latest.execution.delegationId, lane: `capability:${latest.execution.capability}` as const, task: latest.execution.task,
      status: task.status === 'completed' ? 'completed' as const : task.status === 'superseded' ? 'superseded' as const
        : latest.result?.status === 'returned' ? 'progress' as const : 'pending' as const,
      resultPreview: delivery?.text ?? null }];
  });
}
export function readTaskActiveDelegation(result: EvalOrchestratorStateSnapshot) {
  const parsed = workQueueSnapshotSchema.safeParse(result.workQueue);
  if (!parsed.success) return null;
  const pending = new Set(parsed.data.items.filter(task => task.status === 'pending').map(task => task.id));
  const latest = readCapabilityExecutions(result.messages ?? [])
    .filter(row => row.metadata.runId === result.runId && pending.has(row.execution.workItemId)).at(-1);
  if (!latest) return null;
  return { id: latest.execution.delegationId, lane: `capability:${latest.execution.capability}` as const,
    task: latest.execution.task, contextSummary: latest.execution.briefing, runId: String(latest.metadata.runId),
    status: latest.result?.status === 'returned' ? 'awaiting_decision' : 'pending',
    resultPreview: null };
}
export function hasObservedDelegation(result: EvalOrchestratorStateSnapshot): boolean {
  return readRunDelegationSummaries(result).some((task) => task.status === 'progress' || task.status === 'completed');
}
