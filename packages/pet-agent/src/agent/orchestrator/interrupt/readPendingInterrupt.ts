import { createHash } from 'node:crypto';
import {
  isHumanReviewBatchInterruptPayload,
  isHumanReviewInterruptPayload,
  type HumanReviewInterruptPayload,
  type ReviewSpec,
} from '../../../types/reviewSpec';
import {
  isHumanReviewCancelResume,
  ReviewResponseResolutionError,
  validateHumanReviewSubmission,
} from '../review/reviewResponseResolver';

export const HUMAN_REVIEW_INTERRUPT_KIND = 'human_review' as const;

/**
 * What a pending interrupt looks like once decoded. The Host carries this
 * shape without reading `kind`; only the Runtime and the interface renderers
 * interpret the payload. Reviews stay in their stored `ReviewSpec` form —
 * projecting them onto the wire is the Host's job, not the decoder's.
 */
export type PendingInterruptPayload = { kind: typeof HUMAN_REVIEW_INTERRUPT_KIND; reviews: ReviewSpec[] };

export type PendingInterrupt = {
  interruptId: string;
  payload: PendingInterruptPayload;
  /** Only the Runtime needs these native addresses to split a combined form. */
  groups?: { interruptId: string; reviewIds: string[] }[];
};

/**
 * Thrown when the graph holds an interrupt this Runtime version cannot decode.
 * Reporting "no interrupt" instead would strand the run: the Host would admit
 * new work against a checkpoint that is waiting for a person.
 */
export class UnknownInterruptPayloadError extends Error {
  readonly interruptId: string;

  constructor(interruptId: string) {
    super(
      `Interrupt ${interruptId} carries a payload this Runtime cannot decode.`,
    );
    this.name = 'UnknownInterruptPayloadError';
    this.interruptId = interruptId;
  }
}

/** A Worker may itself review several tools. Keep each native batch intact. */
export function readPendingInterrupt(snapshot: unknown): PendingInterrupt | null {
  const tasks = (snapshot as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return null;
  const byId = new Map<string, HumanReviewInterruptPayload[]>();
  for (const task of tasks) {
    if (!Array.isArray(task?.interrupts)) continue;
    for (const raw of task.interrupts) {
      if (typeof raw?.id !== 'string' || !raw.id) continue;
      const { id, value } = raw;
      if (byId.has(id)) throw new UnknownInterruptPayloadError(id);
      if (isHumanReviewBatchInterruptPayload(value)) byId.set(id, value.reviews);
      else if (isHumanReviewInterruptPayload(value)) byId.set(id, [value]);
      else throw new UnknownInterruptPayloadError(id);
    }
  }
  if (!byId.size) return null;
  // A reopened snapshot may enumerate tasks in a different order. Bind the
  // form to the exact pending actions, including options and authorization effects.
  const entries = [...byId].sort(([a], [b]) => a.localeCompare(b));
  const kind = HUMAN_REVIEW_INTERRUPT_KIND;
  if (entries.length === 1) {
    const [interruptId, batch] = entries[0];
    return { interruptId, payload: { kind, reviews: batch.map(item => item.review) } };
  }
  const interruptId = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const groups = entries.map(([id, batch]) => ({ interruptId: id, reviewIds: batch.map(item => item.review.id) }));
  // Different Workers may use the same provider tool-call ID.
  const reviews = entries.flatMap(([id, batch]) => batch.map(({ review }, index) => ({
    ...review, id: `${id}/${index}/${review.id}`,
  })));
  return { interruptId, payload: { kind, reviews }, groups };
}

/** Validate the whole form before allowing LangGraph to consume any answers. */
export function buildReviewResume(
  pending: PendingInterrupt | null,
  resume: { interruptId: string; value: unknown },
): Record<string, unknown> {
  if (!pending || pending.interruptId !== resume.interruptId) {
    throw new ReviewResponseResolutionError('stale_review', 'This review is no longer pending.');
  }
  const { groups, payload } = pending;
  if (!groups) return { [pending.interruptId]: resume.value };
  if (isHumanReviewCancelResume(resume.value)) {
    return Object.fromEntries(groups.map(group => [group.interruptId, resume.value]));
  }
  const { decisions: submitted, stopIndex } = validateHumanReviewSubmission(payload.reviews, resume.value);

  // A rejection or new direction belongs only to its Worker. Cancel all
  // other pending calls, including previously approved ones in this form.
  let offset = 0;
  return Object.fromEntries(groups.map(({ interruptId, reviewIds }) => {
    const start = offset;
    offset += reviewIds.length;
    if (stopIndex !== -1 && (stopIndex < start || stopIndex >= offset)) return [interruptId, { action: 'cancel' }];
    const decisions = submitted.slice(start, offset)
      .map((decision, index) => ({ ...decision, reviewId: reviewIds[index] }));
    return [interruptId, { decisions }];
  }));
}
