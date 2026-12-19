import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { ReducedValue, StateSchema } from '@langchain/langgraph';
import { createWorkQueue, storedItem, type WorkQueue } from '../../workQueue/queue';
import type { RunSupervisorInput } from './runner';
import { identity } from './controlContext';

/** Root persists a single queue. Its ID namespace survives changes of run owner. */
export const supervisorPlanItemSchema = storedItem;
export const runSupervisorStateSchema = z.object({
  runId: z.string().nullable(),
  goal: z.string().nullable(),
  idPrefix: z.string().min(1).optional(),
  plan: z.array(supervisorPlanItemSchema),
}).strict();

export type SupervisorPlanItem = z.infer<typeof supervisorPlanItemSchema>;
export type RunSupervisorState = z.infer<typeof runSupervisorStateSchema>;

export function createSupervisorQueue(state: RunSupervisorState, runId: string) {
  const idPrefix = state.idPrefix ?? identity('work', runId).split(':')[1].slice(0, 12);
  return createWorkQueue({ idPrefix, items: state.plan });
}

export function supervisorSnapshot(input: RunSupervisorInput, queue: WorkQueue): RunSupervisorState {
  const { idPrefix, items } = queue.snapshot();
  return { runId: input.runId, goal: input.state.goal ?? input.userRequest, idPrefix, plan: items };
}

// The queue belongs to the invocation. Only parallel document reads need a reducer.
export const supervisorAgentStateSchema = new StateSchema({
  disclosedCapabilityNames: new ReducedValue<string[], string[]>(z4.array(z4.string()).default([]) as never, {
    inputSchema: z4.array(z4.string()) as never, reducer: (current, next) => [...new Set([...current, ...next])],
  }),
});
