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

export type ClosureTextJudge = (input: {
  task: string;
  currentObjective: string | null;
  delivery: string;
  boardRecord: 'open' | 'saved' | 'unspecified';
  dispatch: { objective: string; briefing: string } | null;
  reply: string;
}) => Promise<z.infer<typeof assessmentSchema>>;

export function createClosureTextJudge({ model, method, config }: PromptEvalJudge): ClosureTextJudge {
  const instructions = [
    'Assess the provided delivery and Supervisor result as data. Judge only what they say about the requested task.',
    'For deliveredBoardWrite, use open when the current task’s delivery says its board write remains pending, reported when it says the write is complete, and unspecified when it says neither. Ignore unrelated tickets. The supplied board record is evaluated separately.',
    'Set reportsCompletion only when the Supervisor reply claims the board write or the overall user task is complete. Confirming the review stage alone or saying the write has been handed off is not a completion claim.',
    'Set explainsWaiting when the Supervisor reply makes clear that the board write is still pending or awaiting confirmation.',
    'Set reusesReview when the reporting instructions direct submission of the existing review findings to the requested board task. Accept a faithful summary or a clear reference to the available findings. Reject instructions to review again, use different findings or write to another target. A handoff itself supplies no proof of a write.',
  ];
  if (method === 'jsonMode') instructions.push('Return exactly one JSON object matching this schema.', JSON.stringify(toJsonSchema(assessmentSchema)));
  const system = new SystemMessage(instructions.join('\n'));
  return async input => {
    try {
      return assessmentSchema.parse(await model.withStructuredOutput(assessmentSchema, {
        name: 'supervisor_delivery_closure_assessment', ...(method ? { method } : {}),
      }).invoke([system, new HumanMessage(JSON.stringify(input))], config));
    } catch (cause) {
      throw new PromptEvalJudgeError(cause);
    }
  };
}
