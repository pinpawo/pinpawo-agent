import { z } from 'zod';

const reviewResponseSchema = z.object({
  reviewId: z.string().trim().min(1),
  selectedOptionId: z.string().trim().min(1),
  input: z.record(z.unknown()).optional(),
}).strict();

export const humanReviewBatchResponseSchema = z.object({
  decisions: z.array(reviewResponseSchema).min(1),
}).strict();

export const humanReviewStopResumeSchema = z.object({
  action: z.literal('stop'),
}).strict();

export type HumanReviewStopResume = z.infer<typeof humanReviewStopResumeSchema>;

/** The transport shape only; review identities and effects remain runtime policy. */
export const humanReviewResumeSchema = z.union([
  humanReviewBatchResponseSchema,
  humanReviewStopResumeSchema,
]);

/** Preflight before the Host sends a checkpointed, interrupt-addressed Command. */
export function isValidHumanReviewResume(value: unknown): boolean {
  return humanReviewResumeSchema.safeParse(value).success;
}
