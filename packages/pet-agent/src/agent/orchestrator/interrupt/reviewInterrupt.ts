import type { ToolCall } from '@langchain/core/messages';
import { interrupt, isInvalidResume } from '@langchain/langgraph';
import {
  applyReviewEffects,
  ReviewEffectApplicationError,
  type ToolAuthorizationRecord,
} from '../../../autoReview/reviewAuthorizations';
import type { ToolAuthorizationMatcher } from '../../../autoReview/authorizationMatchers';
import {
  resolveHumanReviewBatchResume,
  ReviewResponseResolutionError,
} from '../review/reviewResponseResolver';
import {
  appendReviewViewMessage,
  type HumanReviewBatchInterruptPayload,
  type HumanReviewInterruptPayload,
  type ReviewSpec,
} from '../../../types/reviewSpec';
import { humanReviewBatchResponseSchema } from '../review/reviewResponseSchema';
import type { AgentInterrupt } from './agentInterrupt';
import type { PendingInterrupt } from './readPendingInterrupt';

export type ReviewInterruptReview = {
  toolCall: ToolCall;
  toolkitName: string;
  toolName: string;
  input: unknown;
  reviewPayload: HumanReviewInterruptPayload;
  authorizationMatcher: ToolAuthorizationMatcher | null;
};

export type ReviewInterruptResolution = {
  approvedOnce: ReviewInterruptReview[];
  authorizations: ToolAuthorizationRecord[];
  feedback: {
    toolCall: ToolCall;
    source: 'human_reject' | 'human_respond';
    content: string;
  }[];
};

export type ReviewInterruptOptions = {
  reviews: ReviewInterruptReview[];
};

function appendInvalidDecisionReview(review: ReviewSpec): ReviewSpec {
  const message = '无法识别你的决定。请批准、拒绝，或直接输入新的处理方向。';
  return { ...review, view: appendReviewViewMessage(review.view, message) };
}

/** Return a temporary display copy. Invalid input does not change the pending actions. */
export function withInvalidReviewResponseNotice(pending: PendingInterrupt): PendingInterrupt {
  return {
    ...pending,
    payload: {
      ...pending.payload,
      reviews: pending.payload.reviews.map(appendInvalidDecisionReview),
    },
  };
}

export class ReviewInterrupt implements AgentInterrupt<
  HumanReviewBatchInterruptPayload,
  ReviewInterruptResolution
> {
  readonly kind = 'review_batch';
  readonly #reviews: ReviewInterruptReview[];

  constructor({ reviews }: ReviewInterruptOptions) {
    if (reviews.length === 0) {
      throw new Error('ReviewInterrupt requires at least one review.');
    }
    this.#reviews = reviews;
  }

  interaction(): HumanReviewBatchInterruptPayload {
    return {
      kind: this.kind,
      reviews: this.#reviews.map((review) => review.reviewPayload),
    };
  }

  async resume(value: unknown): Promise<ReviewInterruptResolution> {
    // Validate the entire form first. Only the caller commits the resulting grants.
    const resolutions = resolveHumanReviewBatchResume(
      this.#reviews.map(({ reviewPayload }) => ({
        reviewSpec: reviewPayload.review,
        pendingAction: reviewPayload.pendingAction,
      })),
      value,
    );
    const approvedOnce: ReviewInterruptReview[] = [];
    const authorizations: ToolAuthorizationRecord[] = [];
    const feedback: ReviewInterruptResolution['feedback'] = [];
    for (const [index, { decision, effects }] of resolutions.entries()) {
      const review = this.#reviews[index]!;
      if (decision.type === 'approve') {
        if (!effects.length) approvedOnce.push(review);
        authorizations.push(...await applyReviewEffects({
          toolName: review.toolName,
          matcher: review.authorizationMatcher,
          effects,
        }));
        continue;
      }

      const source = decision.type === 'respond' ? 'human_respond' : 'human_reject';
      feedback.push({
        toolCall: review.toolCall,
        source,
        content: JSON.stringify({
          ok: false,
          cancelled: true,
          source,
          toolName: review.toolName,
          toolkitName: review.toolkitName,
          reason: decision.message ?? 'tool call rejected by user',
          input: review.input,
          retryable: false,
          guidance: decision.type === 'respond'
            ? 'Treat the user response as new task guidance. Do not retry this action.'
            : 'Respect the rejection. Do not retry this action.',
        }),
      });
    }
    return { approvedOnce, authorizations, feedback };
  }

  async run(): Promise<ReviewInterruptResolution> {
    const request = this.interaction();
    let payload = request;
    while (true) {
      try {
        const value = interrupt<HumanReviewBatchInterruptPayload, unknown>(payload, {
          responseSchema: humanReviewBatchResponseSchema,
        });
        return await this.resume(value);
      } catch (error) {
        if (
          !isInvalidResume(error)
          && !(error instanceof ReviewResponseResolutionError)
          && !(error instanceof ReviewEffectApplicationError)
        ) {
          // GraphInterrupt is control flow and must reach LangGraph unchanged.
          throw error;
        }
        payload = {
          ...request,
          // Replay consumes prior replies in order. Each failed effect creates
          // a distinct question even when its error and native ID are unchanged.
          attempt: (payload.attempt ?? 0) + 1,
          error: 'invalid_decision',
          reviews: request.reviews.map(item => ({
            ...item, error: 'invalid_decision', review: appendInvalidDecisionReview(item.review),
          })),
        };
      }
    }
  }
}
