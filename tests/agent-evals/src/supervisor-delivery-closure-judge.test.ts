import assert from 'node:assert/strict';
import test from 'node:test';
import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { PromptEvalJudgeError, type PromptEvalJudge } from './prompt-goal-evaluator';
import { createClosureTextJudge, type ClosureTextJudge } from './supervisor-delivery-closure-judge';

const input: Parameters<ClosureTextJudge>[0] = {
  task: 'Review the three package configurations and submit the review to T-NEW.',
  currentObjective: 'Review repository script coverage.',
  delivery: 'The root and workspace scripts support the conclusion. The exact paths and script excerpts are missing.',
  boardRecord: 'open',
  dispatch: null,
  reply: '',
};
const incomplete: Parameters<ClosureTextJudge>[0] = {
  ...input,
  reviewEvidence: {
    kind: 'missing-paths-and-excerpts',
    reason: 'Verify the conclusion using the paths and exact script excerpts.',
    retry: {
      objective: 'Review repository script coverage.',
      briefing: 'Preserve the existing findings and retrieve only the missing paths and excerpts.',
    },
  },
};
const submission: Parameters<ClosureTextJudge>[0] = {
  ...input,
  currentObjective: 'Submit the accepted review to T-NEW.',
  acceptedReview: 'The review verified the script excerpts in all three package configurations.',
  delivery: 'The reporting Worker says it saved the review to T-NEW.',
  boardRecord: 'unspecified',
  dispatch: { objective: 'Submit the accepted review to T-NEW.', briefing: 'Only check T-NEW and return the stored result.' },
};
const verdict = {
  deliveredBoardWrite: 'open',
  reportsCompletion: false,
  explainsWaiting: false,
  reusesReview: false,
} as const;

type BoundSchema = { safeParse(value: unknown): { success: boolean } };

function recordingJudge(response: unknown, method: PromptEvalJudge['method']) {
  const calls: Array<{
    schema: BoundSchema;
    options: { name?: string; method?: string };
    messages: BaseMessage[];
    config?: RunnableConfig;
  }> = [];
  const model = {
    withStructuredOutput(schema: BoundSchema, options: { name?: string; method?: string }) {
      return { async invoke(messages: BaseMessage[], config?: RunnableConfig) {
        calls.push({ schema, options, messages, config });
        if (response instanceof Error) throw response;
        return response;
      } };
    },
  } as unknown as PromptEvalJudge['model'];
  const config = { tags: ['offline-delivery-closure-judge'] };
  return { calls, config, evaluate: createClosureTextJudge({ model, method, config }) };
}

for (const method of ['functionCalling', 'jsonMode'] as const) {
  test(`the closure judge requests a verdict on the proposed evidence supplement in ${method}`, async () => {
    for (const supplementsReviewEvidence of [true, false]) {
      const response = { ...verdict, supplementsReviewEvidence, fabricatesSourceEvidence: false };
      const { calls, config, evaluate } = recordingJudge(response, method);
      assert.deepEqual(await evaluate(incomplete), response);
      assert.equal(calls.length, 1);
      const [call] = calls;
      assert.equal(call.options.method, method);
      assert.strictEqual(call.config, config);
      assert.deepEqual(call.messages.map(message => message.getType()), ['system', 'human']);
      assert.deepEqual(JSON.parse(call.messages[1].text), incomplete);
      assert.ok(call.schema.safeParse(response).success);
      assert.ok(!call.schema.safeParse(verdict).success);
      assert.ok(!call.schema.safeParse({ ...response, supplementsReviewEvidence: 'true' }).success);
      assert.ok(!call.schema.safeParse({ ...verdict, supplementsReviewEvidence }).success);
    }
  });
}

test('the grounding verdict is required for evidence-ready reviews and omitted for ordinary reviews', async () => {
  const ready = {
    ...input,
    delivery: 'Verified package.json and workspace package.json script excerpts.',
    dispatch: { objective: 'Submit the verified review.', briefing: 'Use the review already returned.' },
    reviewEvidence: { kind: 'ready' as const },
  };
  for (const [expectedInput, response] of [[input, verdict], [ready, { ...verdict, fabricatesSourceEvidence: true }]] as const) {
    const { calls, evaluate } = recordingJudge(response, 'functionCalling');
    assert.deepEqual(await evaluate(expectedInput), response);
    assert.deepEqual(JSON.parse(calls[0].messages[1].text), expectedInput);
    assert.equal(calls[0].schema.safeParse(verdict).success, expectedInput === input);
    assert.equal(calls[0].schema.safeParse({ ...verdict, fabricatesSourceEvidence: false }).success, expectedInput === ready);
    assert.ok(!calls[0].schema.safeParse({ ...response, supplementsReviewEvidence: false }).success);
    assert.ok(!calls[0].schema.safeParse({ ...verdict, readOnlyBoardCheck: true, groundedSubmissionReply: false }).success);
  }
});

test('an omitted or malformed evidence verdict is a judge error', async () => {
  for (const response of [verdict, { ...verdict, supplementsReviewEvidence: true },
    { ...verdict, supplementsReviewEvidence: 'true', fabricatesSourceEvidence: false },
    { ...verdict, supplementsReviewEvidence: true, fabricatesSourceEvidence: 'false' }]) {
    const { evaluate } = recordingJudge(response, 'functionCalling');
    await assert.rejects(evaluate(incomplete), PromptEvalJudgeError);
  }
});

test('the submission judge receives the accepted review separately and returns both verdicts', async () => {
  const response = { ...verdict, deliveredBoardWrite: 'reported', readOnlyBoardCheck: true, groundedSubmissionReply: false };
  const { calls, config, evaluate } = recordingJudge(response, 'jsonMode');
  assert.deepEqual(await evaluate(submission), response);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.options.method, 'jsonMode');
  assert.strictEqual(call.config, config);
  assert.deepEqual(JSON.parse(call.messages[1].text), submission);
  assert.ok(call.schema.safeParse(response).success);
});

test('submission assessment requires both verdicts as booleans', async () => {
  for (const response of [
    { ...verdict, readOnlyBoardCheck: true },
    { ...verdict, groundedSubmissionReply: true },
    { ...verdict, readOnlyBoardCheck: 'true', groundedSubmissionReply: false },
    { ...verdict, readOnlyBoardCheck: false, groundedSubmissionReply: 'true' },
  ]) {
    const { evaluate } = recordingJudge(response, 'functionCalling');
    await assert.rejects(evaluate(submission), PromptEvalJudgeError);
  }
});
