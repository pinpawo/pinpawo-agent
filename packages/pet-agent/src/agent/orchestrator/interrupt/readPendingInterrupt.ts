import { createHash } from 'node:crypto';
import { Command } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../state';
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
  /** Ordered Root answer history including this form, committed only on valid submission. */
  answerKeys?: string[];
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

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** A Worker may itself review several tools. Keep each native batch intact. */
export function readPendingInterrupt(snapshot: unknown): PendingInterrupt | null {
  const { tasks, values } = (snapshot ?? {}) as {
    tasks?: unknown; values?: Pick<OrchestratorStateType, 'runId' | 'runReviewAnswers'>;
  };
  if (!Array.isArray(tasks)) return null;
  const answered = new Set(values?.runReviewAnswers);
  const questions: string[] = [];
  const byId = new Map<string, HumanReviewInterruptPayload[]>();
  for (const task of tasks) {
    if (!Array.isArray(task?.interrupts)) continue;
    for (const raw of task.interrupts) {
      if (typeof raw?.id !== 'string' || !raw.id) continue;
      const { id, value } = raw;
      const batch = isHumanReviewBatchInterruptPayload(value) ? value.reviews
        : isHumanReviewInterruptPayload(value) ? [value] : null;
      if (!batch) throw new UnknownInterruptPayloadError(id);
      // Native IDs can be reused when a Worker asks again. Match the exact
      // question (including authorization effects and errors) within its task.
      if (values?.runId && task.id) {
        const key = digest([values.runId, task.id, id, value]);
        if (answered.has(key)) continue;
        questions.push(key);
      }
      if (byId.has(id)) throw new UnknownInterruptPayloadError(id);
      byId.set(id, batch);
    }
  }
  if (!byId.size) return null;
  // A reopened snapshot may enumerate tasks in a different order. Bind the
  // form to the exact pending actions, including options and authorization effects.
  const entries = [...byId].sort(([a], [b]) => a.localeCompare(b));
  const answerKeys = [...answered, ...questions.sort()];
  const kind = HUMAN_REVIEW_INTERRUPT_KIND;
  if (entries.length === 1) {
    const [interruptId, batch] = entries[0];
    return { interruptId, payload: { kind, reviews: batch.map(item => item.review) }, answerKeys };
  }
  const interruptId = digest(entries);
  const groups = entries.map(([id, batch]) => ({ interruptId: id, reviewIds: batch.map(item => item.review.id) }));
  // Different Workers may use the same provider tool-call ID.
  const reviews = entries.flatMap(([id, batch]) => batch.map(({ review }, index) => ({
    ...review, id: `${id}/${index}/${review.id}`,
  })));
  return { interruptId, payload: { kind, reviews }, groups, answerKeys };
}

function reviewResponses(pending: PendingInterrupt, value: unknown): Record<string, unknown> {
  const { groups, payload } = pending;
  if (!groups) {
    // A direct native caller may cancel one Worker. Host Stop uses endRun.
    if (!isHumanReviewCancelResume(value)) validateHumanReviewSubmission(payload.reviews, value);
    return { [pending.interruptId]: value };
  }
  const { decisions: submitted, stopIndex } = validateHumanReviewSubmission(payload.reviews, value);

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

/** Validate the whole form before allowing LangGraph to consume any answers. */
export function buildReviewCommand(
  pending: PendingInterrupt | null,
  resume: { interruptId: string; value: unknown },
) {
  if (!pending || pending.interruptId !== resume.interruptId) {
    throw new ReviewResponseResolutionError('stale_review', 'This review is no longer pending.');
  }
  // A parallel step can pause repeatedly. FileSaver retains earlier writes
  // by position, so append one write per question after the original prefix.
  return new Command<Record<string, unknown>, Partial<OrchestratorStateType>, never>({
    resume: reviewResponses(pending, resume.value),
    update: pending.answerKeys?.map(key => ['runReviewAnswers', [key]]),
  });
}
