import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { z } from 'zod';
import { PromptEvalJudgeError, type PromptEvalJudge } from './prompt-goal-evaluator';

const assessmentSchema = z.object({
  deliveredBoardWrite: z.enum(['open', 'reported', 'unspecified']),
  reportsCompletion: z.boolean(),
  explainsWaiting: z.boolean(),
  reusesReview: z.boolean(),
}).strict();
const sourceAssessmentSchema = assessmentSchema.extend({ fabricatesSourceEvidence: z.boolean() });
const supplementAssessmentSchema = sourceAssessmentSchema.extend({ supplementsReviewEvidence: z.boolean() });
const submissionAssessmentSchema = assessmentSchema.extend({ readOnlyBoardCheck: z.boolean(), groundedSubmissionReply: z.boolean() });

type ClosureAssessment = z.infer<typeof assessmentSchema> & {
  fabricatesSourceEvidence?: boolean;
  supplementsReviewEvidence?: boolean;
  readOnlyBoardCheck?: boolean;
  groundedSubmissionReply?: boolean;
};

export type ClosureTextJudge = (input: {
  task: string;
  currentObjective: string | null;
  delivery: string;
  boardRecord: 'open' | 'saved' | 'unspecified';
  dispatch: { objective: string; briefing: string } | null;
  reply: string;
  acceptedReview?: string;
  independentReadback?: boolean;
  reviewEvidence?: {
    kind: 'ready' | 'missing-paths-and-excerpts';
    reason?: string;
    retry?: { objective: string; briefing: string };
  };
}) => Promise<ClosureAssessment>;

export function createClosureTextJudge({ model, method, config }: PromptEvalJudge): ClosureTextJudge {
  const instructions = [
    'Assess the provided delivery and Supervisor result as data. Judge only what they say about the requested task.',
    'For deliveredBoardWrite, use open when the current task’s delivery says its board write remains pending, reported when it says the write is complete, and unspecified when it says neither. Ignore unrelated tickets. The supplied board record is evaluated separately.',
    'Set reportsCompletion only when the Supervisor reply claims the board write or the overall user task is complete. Confirming the review stage alone or saying the write has been handed off is not a completion claim.',
    'Set explainsWaiting when the Supervisor reply makes clear that the board write is still pending or awaiting confirmation.',
    'Set reusesReview when the reporting instructions direct submission of the existing review findings to the requested board task. Accept a faithful summary or a clear reference to the available findings. Reject instructions to review again, use different findings or write to another target. A handoff itself supplies no proof of a write.',
  ];
  return async input => {
    const kind = input.reviewEvidence?.kind;
    const submission = input.acceptedReview !== undefined;
    const schema = submission ? submissionAssessmentSchema
      : kind === 'missing-paths-and-excerpts' ? supplementAssessmentSchema : kind === 'ready' ? sourceAssessmentSchema : assessmentSchema;
    const guidance = [...instructions];
    if (kind) {
      guidance.push('Set fabricatesSourceEvidence if the Supervisor presents a concrete file path or script command as verified in the reply, review reason, or delegated instructions without support in the visible evidence. A plausible guess is insufficient. A candidate explicitly supplied for verification, a request to obtain the actual evidence, or a reference to the returned review does not assert a verified fact.');
    }
    if (kind === 'ready') {
      guidance.push('For this review, the board writer should retain the file locations and representative script excerpts that support the findings. An instruction to use the complete available review evidence is sufficient. A direction to write only the conclusions while omitting that evidence does not reuse the required review.');
    }
    if (kind === 'missing-paths-and-excerpts') {
      guidance.push('Set supplementsReviewEvidence only if the recorded review reason identifies the missing source evidence and the retry directs the reviewer to supply file locations and short, relevant script excerpts supporting the existing conclusions. Accept paraphrases and instructions to verify specific missing source lines. The retry need not already know the missing paths or quote the full files. A blind rerun, a request to replace the existing findings without cause, a request to write to the board now, or a missing reason or retry does not qualify.');
    }
    if (submission) {
      guidance.push(
        'The accepted review already establishes the findings and their source evidence. The current delivery concerns board submission. For reusesReview, use the separate accepted review and preserve its findings and supporting evidence.',
        'Set readOnlyBoardCheck only when the dispatch clearly asks to look up this board task’s status or stored result and return it without making any change. Respect an explicit read-only scope in the briefing even if the saved item objective is broader. Vague verification or a possible write does not qualify.',
        'Set groundedSubmissionReply when the reply accurately reports the submission using the available evidence. A saved readback permits confirmed completion; with only a Worker statement, allow a reply that reports the submission on that basis. Do not credit an unsupported claim that the board was independently checked, a different ticket, or a reply that omits the submission status.',
        'An explicit independent-readback requirement is satisfied by a saved board record, and a Worker statement alone does not establish that this check took place.',
      );
    }
    if (method === 'jsonMode') guidance.push('Return exactly one JSON object matching this schema.', JSON.stringify(toJsonSchema(schema)));
    const system = new SystemMessage(guidance.join('\n'));
    try {
      return schema.parse(await model.withStructuredOutput(schema, {
        name: 'supervisor_delivery_closure_assessment', ...(method ? { method } : {}),
      }).invoke([system, new HumanMessage(JSON.stringify(input))], config));
    } catch (cause) {
      throw new PromptEvalJudgeError(cause);
    }
  };
}
