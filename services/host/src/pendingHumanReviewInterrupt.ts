import type { HumanReviewResponse } from '@pinpawo/agent-contracts';
import {
  isHumanReviewStopResume,
  ReviewResponseResolutionError,
  toInternalReviewResponse,
  validateHumanReviewSubmission,
  type ReviewResponse,
  type ReviewSpec,
} from '@pinpawo/pet-agent';

/**
 * A form either answers every review or stops the entire run. Only a
 * complete set of decisions can become a LangGraph resume command.
 */
export type ReviewResumeValue =
  | { decisions: HumanReviewResponse[] }
  | { action: 'stop' };

export function readReviewResumeValue(value: unknown): ReviewResumeValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (isHumanReviewStopResume(record)) return { action: 'stop' };
  if (!Array.isArray(record.decisions) || Object.keys(record).length !== 1) {
    return null;
  }
  return { decisions: record.decisions as HumanReviewResponse[] };
}

export function validateHumanReviewResponses(
  reviews: readonly ReviewSpec[],
  responses: HumanReviewResponse[],
): ReviewResponse[] {
  return validateHumanReviewSubmission(reviews, { decisions: responses.map(toInternalReviewResponse) }).decisions;
}

type HumanReviewResumeValue = { decisions: ReviewResponse[] } | { action: 'stop' };

/** What the person decided, for logging. Not a message type. */
export type HumanReviewResolutionSource =
  | {
      type: 'review_decision';
      interactionId: string;
      selectedOptionId: string;
      decisionCount: number;
    }
  | {
      type: 'review_stop';
      decisionCount: 0;
    };

/** Translate a reply using the review specs for the already matched interrupt. */
export function resolveHumanReviewAnswer(
  reviews: readonly ReviewSpec[],
  value: unknown,
): { resume: HumanReviewResumeValue; source: HumanReviewResolutionSource }
  | { code: 'interrupt_response_invalid' | 'interrupt_stale' | 'interrupt_closed' } {
  const requested = readReviewResumeValue(value);
  if (!requested) return { code: 'interrupt_response_invalid' };

  if ('decisions' in requested) {
    let decisions: ReviewResponse[];
    try {
      decisions = validateHumanReviewResponses(reviews, requested.decisions);
    } catch (error) {
      console.warn('[human-review] response rejected:', error instanceof Error ? error.message : String(error));
      const stale = error instanceof ReviewResponseResolutionError && error.code === 'stale_review';
      return { code: stale ? 'interrupt_stale' : 'interrupt_response_invalid' };
    }
    const finalDecision = decisions.at(-1)!;
    return {
      resume: { decisions },
      source: {
        type: 'review_decision',
        interactionId: finalDecision.reviewId,
        selectedOptionId: finalDecision.selectedOptionId,
        decisionCount: decisions.length,
      },
    };
  }

  if (!reviews.length) return { code: 'interrupt_closed' };
  return {
    resume: requested,
    source: {
      type: 'review_stop',
      decisionCount: 0,
    },
  };
}
