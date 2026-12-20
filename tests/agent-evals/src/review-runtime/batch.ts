import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readPendingInterrupt as decode, type PendingInterrupt } from '../../../../packages/pet-agent/src/agent/orchestrator/interrupt/readPendingInterrupt';
import { buildReviewSpec, type ReviewResponse } from '../../../../packages/pet-agent/src/types/reviewSpec';

type Pause = { id?: string; value?: unknown };
type Snapshot = { tasks: { interrupts?: Pause[] }[] };

function collect(snapshot: Snapshot) {
  return snapshot.tasks.flatMap(task => task.interrupts ?? []).map(({ id, value }) => {
    assert.ok(id);
    const actions = (value as { actionRequests?: { name: string; args: unknown }[] }).actionRequests;
    const reviews = actions ? actions.map((a, i) => buildReviewSpec({
      id: JSON.stringify([i, a.name, a.args]),
      view: { kind: 'plain', body: a.name + ' ' + JSON.stringify(a.args) },
      options: [
        { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
        { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
      ],
    })) : decode({ tasks: [{ interrupts: [{ id, value }] }] })!.payload.reviews;
    return { id, native: !!actions, reviews };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

// One form. Namespace item IDs because two Workers may use the same tool call ID.
export function readPendingInterrupt(snapshot: Snapshot): PendingInterrupt | null {
  const parts = collect(snapshot);
  if (!parts.length) return null;
  const reviews = parts.flatMap(p => p.reviews.map(r => ({ ...r, id: p.id + '/' + r.id })));
  const interruptId = createHash('sha256').update(JSON.stringify(reviews)).digest('hex');
  return { interruptId, payload: { kind: 'human_review', reviews } };
}

export function batchResume(snapshot: Snapshot, answer: Record<string, { decisions: ReviewResponse[] }>) {
  const batch = readPendingInterrupt(snapshot);
  assert.ok(batch);
  assert.deepEqual(Object.keys(answer), [batch.interruptId], 'stale form');
  const { decisions } = answer[batch.interruptId];
  // Host can submit immediately at the first rejection. A partial approval
  // by itself must never release either branch.
  assert.deepEqual(decisions.map(d => d.reviewId), batch.payload.reviews.slice(0, decisions.length).map(r => r.id));
  assert.ok(decisions.every(d => ['approve', 'reject'].includes(d.selectedOptionId)));
  const type = decisions.some(d => d.selectedOptionId === 'reject') ? 'reject' : 'approve';
  if (type === 'approve') assert.equal(decisions.length, batch.payload.reviews.length);
  return Object.fromEntries(collect(snapshot).map(p => [p.id, {
    decisions: p.reviews.map(r => p.native ? { type } : { reviewId: r.id, selectedOptionId: type }),
  }]));
}
