import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReviewSpec } from '@pinpawo/pet-agent';
import {
  resolveHumanReviewAnswer,
  validateHumanReviewResponses,
} from './pendingHumanReviewInterrupt';

function reviewSpec(id: string): ReviewSpec {
  return {
    id,
    schemaVersion: 1,
    view: { kind: 'plain', body: `Review ${id}` },
    options: [
      {
        id: 'approve',
        label: 'Approve',
        decision: { type: 'approve' },
      },
      {
        id: 'reject',
        label: 'Reject',
        decision: { type: 'reject' },
      },
    ],
  };
}

test('human review interrupt rejects partial approval resumes', () => {
  const reviews = ['review-1', 'review-2'].map(reviewSpec);

  assert.deepEqual(resolveHumanReviewAnswer(reviews, {
    decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }],
  }), { code: 'interrupt_response_invalid' });
});

test('a rejection still requires the remaining decisions in form order', () => {
  const reviews = ['review-1', 'review-2'].map(reviewSpec);
  const reject = { interactionId: 'review-1', selectedOptionId: 'reject' };
  assert.deepEqual(resolveHumanReviewAnswer(reviews, { decisions: [reject] }), { code: 'interrupt_response_invalid' });
  assert.deepEqual(validateHumanReviewResponses(reviews, [
    reject, { interactionId: 'review-2', selectedOptionId: 'approve' },
  ]), [
    { reviewId: 'review-1', selectedOptionId: 'reject' },
    { reviewId: 'review-2', selectedOptionId: 'approve' },
  ]);
});

test('a malformed decision invalidates the entire mixed form before translation', () => {
  const reviews = ['review-1', 'review-2'].map(reviewSpec);
  const reject = { interactionId: 'review-1', selectedOptionId: 'reject' };
  const approve = { interactionId: 'review-2', selectedOptionId: 'approve' };
  for (const invalid of [{ input: false }, { input: null }, { action: 'stop' }, { effects: [] }]) {
    for (const decisions of [[reject, { ...approve, ...invalid }], [{ ...reject, ...invalid }, approve]]) {
      assert.throws(() => validateHumanReviewResponses(reviews, decisions), { code: 'invalid_response' });
      assert.deepEqual(resolveHumanReviewAnswer(reviews, { decisions }), { code: 'interrupt_response_invalid' });
    }
  }
});

for (const count of [1, 2]) {
  test(`a complete form with ${count} decisions keeps its batch shape`, () => {
    const ids = ['review-1', 'review-2'].slice(0, count);
    const result = resolveHumanReviewAnswer(ids.map(reviewSpec), {
      decisions: ids.map(interactionId => ({ interactionId, selectedOptionId: 'approve' })),
    });
    assert.ok('resume' in result);
    assert.deepEqual(result.resume, {
      decisions: ids.map(reviewId => ({ reviewId, selectedOptionId: 'approve' })),
    });
  });
}

test('human review interrupt rejects decisions for mismatched interaction order', () => {
  const reviews = ['review-1', 'review-2'].map(reviewSpec);

  assert.throws(() => validateHumanReviewResponses(reviews, [
      { interactionId: 'review-2', selectedOptionId: 'approve' },
      { interactionId: 'review-1', selectedOptionId: 'approve' },
    ]));
});

test('a stale decision cannot produce a resume', () => {
  assert.deepEqual(resolveHumanReviewAnswer([reviewSpec('review-1')], {
    decisions: [{ interactionId: 'review-stale', selectedOptionId: 'approve' }],
  }), { code: 'interrupt_stale' });
});

test('Stop addresses the entire pending form and cannot include decisions', () => {
  const reviews = ['review-1', 'review-2'].map(reviewSpec);
  assert.deepEqual(resolveHumanReviewAnswer(reviews, { action: 'stop' }), {
    resume: { action: 'stop' },
    source: { type: 'review_stop', decisionCount: 0 },
  });
  assert.deepEqual(resolveHumanReviewAnswer([], { action: 'stop' }), { code: 'interrupt_closed' });
  for (const value of [{ action: 'cancel' }, { action: 'stop', decisions: [] }]) {
    assert.deepEqual(resolveHumanReviewAnswer(reviews, value), { code: 'interrupt_response_invalid' });
  }
});

test('human review rejection preserves the chosen option', () => {
  assert.deepEqual(resolveHumanReviewAnswer([reviewSpec('review-1')], {
    decisions: [{ interactionId: 'review-1', selectedOptionId: 'reject' }],
  }), {
    resume: { decisions: [{ reviewId: 'review-1', selectedOptionId: 'reject' }] },
    source: { type: 'review_decision', interactionId: 'review-1', selectedOptionId: 'reject', decisionCount: 1 },
  });
});
