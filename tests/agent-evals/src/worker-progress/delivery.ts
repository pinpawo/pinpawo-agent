import { createHash } from 'node:crypto';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';

export function readWorkerExecutions(messages: readonly unknown[]) {
  return readCapabilityExecutions(messages).map(({ execution, result }) => ({
    ...execution, status: result.status, delivery: result.delivery?.text,
    deliverables: result.deliverables ?? [],
  }));
}

// Only the assignment and its own handoff. A later correction, a progress
// lookup or a private tool receipt must not fill a gap in this delivery.
export function deliveryCards(request: string, executions: ReturnType<typeof readWorkerExecutions>) {
  return executions.flatMap(({ delegationId, capability, task, briefing, status, delivery, deliverables }) => {
    if (status !== 'returned' || !delivery) return [];
    const card = { request, capability, task, briefing, delivery, deliverables };
    const id = createHash('sha256').update(delegationId).update(JSON.stringify(card)).digest('hex').slice(0, 12);
    return [{ id, card }];
  });
}
