import { z as z4 } from 'zod/v4';
import { registry } from '@langchain/langgraph/zod';
import { createWorkQueue, type WorkQueueSnapshot } from '../../workQueue/queue';
import { workQueueStateSchema } from '../../workQueue/tools';
import type { OrchestratorStateType } from '../state';
import { identity } from './controlContext';

export function initialWorkQueue(runId: string): WorkQueueSnapshot {
  return { idPrefix: identity('work', runId).split(':')[1].slice(0, 12), items: [] };
}

export function hasPendingWork(queue: WorkQueueSnapshot | null) {
  return queue?.items.some(item => item.status === 'pending') ?? false;
}

/** A new request keeps pending work under its previous owner until Entry chooses a route. */
export function prepareWorkQueue({ workQueue, workQueueRunId }: Pick<OrchestratorStateType, 'workQueue' | 'workQueueRunId'>) {
  if (!workQueue || !hasPendingWork(workQueue)) return { workQueue: null, workQueueRunId: null };
  return { workQueue: createWorkQueue(workQueue).snapshot({ pendingOnly: true }), workQueueRunId };
}

// A single update_plan owns each edit. Only parallel document reads merge.
export const supervisorAgentStateSchema = workQueueStateSchema.extend({
  disclosedCapabilityNames: z4.array(z4.string()).default([]).register(registry, {
    reducer: { fn: (current: string[], next: string[]) => [...new Set([...current, ...next])] },
  }),
});
