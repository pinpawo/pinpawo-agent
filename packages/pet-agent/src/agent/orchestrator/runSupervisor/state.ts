import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { ReducedValue, StateSchema } from '@langchain/langgraph';
import {
  createWorkQueue, storedItem, workItemSerialSchema, workQueueSnapshotSchema, type WorkQueue, type WorkQueueSnapshot,
} from '../../workQueue/queue';
import { identity } from './controlContext';

/** Root persists a single queue. Its ID namespace survives changes of run owner. */
export const supervisorPlanItemSchema = storedItem;
export const runSupervisorStateSchema = z.object({
  runId: z.string().nullable(),
  idPrefix: z.string().min(1).optional(),
  nextSerial: workItemSerialSchema.optional(),
  plan: z.array(supervisorPlanItemSchema),
}).strict();

export type SupervisorPlanItem = z.infer<typeof supervisorPlanItemSchema>;
export type RunSupervisorState = z.infer<typeof runSupervisorStateSchema>;

export function emptySupervisorState(): RunSupervisorState {
  return { runId: null, plan: [] };
}

export function hasPendingWork(state: RunSupervisorState) {
  return state.plan.some(item => item.status === 'pending');
}

export function createSupervisorQueue(state: RunSupervisorState, runId: string) {
  const idPrefix = state.idPrefix ?? identity('work', runId).split(':')[1].slice(0, 12);
  return createWorkQueue({ idPrefix, items: state.plan, nextSerial: state.nextSerial });
}

export function supervisorSnapshot(runId: string, queue: WorkQueue | WorkQueueSnapshot): RunSupervisorState {
  const { items, ...ids } = 'snapshot' in queue ? queue.snapshot() : queue;
  return { runId, ...ids, plan: items };
}

/** Only a fresh request retires settled items. Keep the owner until Entry chooses a route. */
export function prepareSupervisorState(state: RunSupervisorState): RunSupervisorState {
  if (!hasPendingWork(state)) return emptySupervisorState();
  if (!state.idPrefix) throw new Error('Pending work requires a queue ID prefix.');
  const queue = createWorkQueue({ idPrefix: state.idPrefix, items: state.plan, nextSerial: state.nextSerial });
  const { items, ...ids } = queue.snapshot({ pendingOnly: true });
  return { runId: state.runId, ...ids, plan: items };
}

// A single update_plan owns each edit. Only parallel document reads merge.
export const supervisorAgentStateSchema = new StateSchema({
  registryDigest: new ReducedValue<string>(z4.string() as never, { reducer: (_, next) => next }),
  workQueue: new ReducedValue<WorkQueueSnapshot>(
    z4.custom<WorkQueueSnapshot>(value => workQueueSnapshotSchema.safeParse(value).success) as never,
    { reducer: (_, next) => next },
  ),
  batchRejection: new ReducedValue<string | null>(z4.string().nullable().default(null) as never, {
    reducer: (_, next) => next,
  }),
  disclosedCapabilityNames: new ReducedValue<string[], string[]>(z4.array(z4.string()).default([]) as never, {
    inputSchema: z4.array(z4.string()) as never, reducer: (current, next) => [...new Set([...current, ...next])],
  }),
});
