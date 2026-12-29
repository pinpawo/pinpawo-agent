import { hasOnlyKeys, isJsonObject, parseHumanReviewBatchResponse } from '@pinpawo/agent-contracts';
import {
  isHumanReviewStopResume,
  ReviewResponseResolutionError,
  toInternalReviewResponse,
  validateHumanReviewSubmission,
  type ReviewResponse,
  type ReviewSpec,
} from '@pinpawo/pet-agent';

/** Validate public fields before translating a decision into the Runtime shape. */
export function validateHumanReviewResponses(
  reviews: readonly ReviewSpec[],
  responses: unknown,
): ReviewResponse[] {
  const batch = parseHumanReviewBatchResponse({ responses });
  if (!batch) throw new ReviewResponseResolutionError('invalid_response', 'Invalid human review responses.');
  return validateHumanReviewSubmission(reviews, { decisions: batch.responses.map(toInternalReviewResponse) }).decisions;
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
  if (isHumanReviewStopResume(value)) {
    if (!reviews.length) return { code: 'interrupt_closed' };
    return {
      resume: { action: 'stop' },
      source: { type: 'review_stop', decisionCount: 0 },
    };
  }
  if (!isJsonObject(value) || !hasOnlyKeys(value, ['decisions'])) {
    return { code: 'interrupt_response_invalid' };
  }
  let decisions: ReviewResponse[];
  try {
    decisions = validateHumanReviewResponses(reviews, value.decisions);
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
