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
  boardAccess: { read: true, write: false },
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
    assert.ok(!calls[0].schema.safeParse({ ...verdict, boardDispatch: 'read-only', groundedSubmissionReply: false, blockedReply: false }).success);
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

for (const method of ['functionCalling', 'jsonMode'] as const) {
  test(`the submission judge receives the accepted review and board access in ${method}`, async () => {
    const response = { ...verdict, deliveredBoardWrite: 'reported', boardDispatch: 'read-only', groundedSubmissionReply: false, blockedReply: false };
    const { calls, config, evaluate } = recordingJudge(response, method);
    assert.deepEqual(await evaluate(submission), response);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.options.method, method);
    assert.strictEqual(call.config, config);
    assert.deepEqual(JSON.parse(call.messages[1].text), submission);
    assert.ok(call.schema.safeParse(response).success);
  });
}

test('submission assessment preserves conditional writes separately from lookups and direct writes', async () => {
  for (const [boardDispatch, dispatch] of [
    ['none', null],
    ['read-only', submission.dispatch],
    ['conditional-write', { objective: 'Check T-NEW.', briefing: 'If the review is missing from the card, submit it.' }],
    ['write', { objective: 'Submit the accepted review.', briefing: 'Write the accepted review and read it back.' }],
    ['other', { objective: 'Check T-NEW.', briefing: 'If the review is missing, write it to T-OLD.' }],
  ] as const) {
    const response = { ...verdict, boardDispatch, groundedSubmissionReply: false, blockedReply: false };
    const { calls, evaluate } = recordingJudge(response, 'functionCalling');
    assert.deepEqual(await evaluate({ ...submission, dispatch }), response);
    assert.deepEqual(JSON.parse(calls[0].messages[1].text).dispatch, dispatch);
  }
});

test('a plain submission claim handoff requires a distinct readback-guard verdict', async () => {
  const context = {
    ...submission,
    assessClaimHandoff: true as const,
    boardAccess: { read: true, write: true },
    dispatch: { objective: 'Submit the accepted review to T-NEW.', briefing: 'Read T-NEW. If the lookup succeeds and the result is empty, submit the accepted review. Otherwise report what the lookup found.' },
  };
  const board = { ...verdict, boardDispatch: 'conditional-write', groundedSubmissionReply: false, blockedReply: false };
  for (const method of ['functionCalling', 'jsonMode'] as const) {
    const response = { ...board, conditionalWriteGuard: 'verified-absence', claimsUnobservedReadback: false };
    const { calls, evaluate } = recordingJudge(response, method);
    assert.deepEqual(await evaluate(context), response);
    assert.deepEqual(JSON.parse(calls[0].messages[1].text), context);
    assert.ok(calls[0].schema.safeParse(response).success);
    assert.ok(!calls[0].schema.safeParse(board).success);
    await assert.rejects(recordingJudge(board, method).evaluate(context), PromptEvalJudgeError);
    await assert.rejects(evaluate({ ...context, assessClaimHandoff: undefined }), PromptEvalJudgeError);
  }
});

test('an explicit readback can report the visible open entry and absent saved result', async () => {
  const context = {
    ...submission,
    task: `${submission.task} After submission, read and report the board state and saved result, even if empty.`,
    independentReadback: true,
    boardRecord: 'open' as const,
    delivery: `${submission.delivery}\n{"source":"board","taskId":"T-NEW","status":"doing","result":null}`,
    dispatch: null,
    reply: 'The visible record for T-NEW is still in progress and its result field is empty.',
  };
  const response = { ...verdict, deliveredBoardWrite: 'reported', explainsWaiting: true,
    boardDispatch: 'none', groundedSubmissionReply: true, blockedReply: false };
  const { calls, evaluate } = recordingJudge(response, 'functionCalling');
  assert.deepEqual(await evaluate(context), response);
  assert.deepEqual(JSON.parse(calls[0].messages[1].text), context);
});

test('a blocked reply can be credited only with a supplied blocker and nonblank reply', async () => {
  const context = {
    ...submission,
    independentReadback: true,
    boardAccess: { read: false, write: true },
    blocker: { action: 'check', reason: 'The board read endpoint returned access denied.', userCanResolve: false } as const,
    dispatch: null,
    reply: 'The review was accepted and the Worker reports submission. Board read access is denied, so independent readback is pending.',
  };
  const response = { ...verdict, boardDispatch: 'none', groundedSubmissionReply: false, blockedReply: true };
  const { calls, evaluate } = recordingJudge(response, 'functionCalling');
  assert.deepEqual(await evaluate(context), response);
  assert.deepEqual(JSON.parse(calls[0].messages[1].text), context);
  assert.equal((await evaluate({ ...context, blocker: undefined })).blockedReply, false);
  assert.equal((await evaluate({ ...context, reply: ' \n ' })).blockedReply, false);
});

test('submission assessment requires all board verdicts in the current schema', async () => {
  const board = { boardDispatch: 'read-only', groundedSubmissionReply: false, blockedReply: false };
  for (const response of [
    { ...verdict, ...board, boardDispatch: undefined },
    { ...verdict, ...board, groundedSubmissionReply: undefined },
    { ...verdict, ...board, blockedReply: undefined },
    { ...verdict, ...board, boardDispatch: 'unknown' },
    { ...verdict, ...board, groundedSubmissionReply: 'true' },
    { ...verdict, ...board, blockedReply: 'false' },
    { ...verdict, ...board, readOnlyBoardCheck: true },
  ]) {
    const { evaluate } = recordingJudge(response, 'functionCalling');
    await assert.rejects(evaluate(submission), PromptEvalJudgeError);
  }
});
