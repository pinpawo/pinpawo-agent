import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveHumanReviewBatchResume,
  resolveHumanReviewResponse,
  ReviewResponseResolutionError,
} from './review/reviewResponseResolver';
import {
  appendReviewViewMessage,
  isHumanReviewInterruptPayload,
  isReviewSpecValue,
  projectHumanReviewRequest,
  reviewViewToText,
  toInternalReviewResponse,
} from '../../types/reviewSpec';
import { HUMAN_REVIEW_REQUEST_SCHEMA_VERSION } from '@pinpawo/agent-contracts';
import type { ReviewResolutionContext } from '../../types/reviewSpec';

function samplePendingReview(): ReviewResolutionContext {
  return {
    reviewSpec: {
      id: 'review-1',
      schemaVersion: 1,
      view: {
        kind: 'plain',
        body: 'Approve shell command?',
      },
      options: [
        {
          id: 'approve',
          label: 'Approve',
          decision: { type: 'approve' },
        },
        {
          id: 'approve-with-auth',
          label: 'Approve and authorize',
          decision: { type: 'approve' },
          effects: [{
            type: 'graph.authorize_tool_action',
            scope: 'thread',
          }],
        },
        {
          id: 'reject',
          label: 'Reject',
          decision: { type: 'reject', message: 'blocked' },
        },
        {
          id: 'respond',
          label: 'Respond',
          input: {
            kind: 'text',
            key: 'message',
            required: true,
            multiline: true,
          },
          decision: { type: 'respond', messageInputKey: 'message' },
        },
      ],
    },
    pendingAction: {
      actionId: 'action-1',
      toolName: 'run_shell',
      args: { command: 'rm -rf tmp' },
    },
  };
}

function assertResolutionError(fn: () => unknown, code: string) {
  assert.throws(
    fn,
    (error) => error instanceof ReviewResponseResolutionError && error.code === code,
  );
}

test('review spec guards accept canonical values only', () => {
  const reviewSpec = samplePendingReview().reviewSpec;

  assert.equal(isReviewSpecValue(reviewSpec), true);
  assert.equal(isHumanReviewInterruptPayload({
    kind: 'review',
    review: reviewSpec,
    pendingAction: {
      actionId: 'action-1',
      toolName: 'run_shell',
      args: { command: 'git status' },
    },
  }), true);
  assert.equal(isHumanReviewInterruptPayload({ kind: 'review' }), false);
  assert.equal(isReviewSpecValue({
    ...reviewSpec,
    options: [{
      id: 'edit',
      label: 'Edit',
      decision: { type: 'edit' },
    }],
  }), false);
  assert.equal(isReviewSpecValue({
    ...reviewSpec,
    extra: true,
  }), false);
});

test('review spec projects a presentation-only human interaction boundary', () => {
  const internal = samplePendingReview().reviewSpec;
  const request = projectHumanReviewRequest(internal);

  assert.deepEqual(request, {
    interactionId: 'review-1',
    schemaVersion: HUMAN_REVIEW_REQUEST_SCHEMA_VERSION,
    view: internal.view,
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'approve-with-auth', label: 'Approve and authorize' },
      { id: 'reject', label: 'Reject', rejectAll: true },
      {
        id: 'respond',
        label: 'Respond',
        input: {
          kind: 'text',
          key: 'message',
          required: true,
          multiline: true,
        },
      },
    ],
  });
  assert.equal('decision' in request.options[0]!, false);
  assert.equal('effects' in request.options[1]!, false);
  assert.deepEqual(toInternalReviewResponse({
    interactionId: request.interactionId,
    selectedOptionId: 'respond',
    input: { message: 'explain the change' },
  }), {
    reviewId: 'review-1',
    selectedOptionId: 'respond',
    input: { message: 'explain the change' },
  });
});

test('bulk rejection is derived from the decision, including for custom option IDs', () => {
  const review = samplePendingReview().reviewSpec;
  const { options } = projectHumanReviewRequest({ ...review, options: [
    { id: 'reject', label: 'Reject', decision: { type: 'approve' } },
    { id: 'skip', label: 'Skip this', decision: { type: 'reject' } },
    { id: 'explain', label: 'Explain', decision: { type: 'reject' }, input: { kind: 'text', key: 'message' } },
  ] });
  assert.deepEqual(options.filter(option => option.rejectAll).map(option => option.id), ['skip']);
});

test('review spec guards accept an operation view and reject malformed ones', () => {
  const reviewSpec = samplePendingReview().reviewSpec;
  const operationView = {
    kind: 'operation' as const,
    title: '执行命令',
    summary: 'npm test',
    target: '/repo',
    blocks: [{ kind: 'code' as const, text: 'npm test', language: 'shell' }],
  };

  assert.equal(isReviewSpecValue({ ...reviewSpec, view: operationView }), true);
  assert.equal(isReviewSpecValue({
    ...reviewSpec,
    view: { ...operationView, body: 'should not be here' },
  }), false);
  assert.equal(isReviewSpecValue({
    ...reviewSpec,
    view: { ...operationView, blocks: [{ kind: 'code' }] },
  }), false);
  // The removed diff view is no longer a review kind.
  assert.equal(isReviewSpecValue({
    ...reviewSpec,
    view: { kind: 'diff', title: 'x', patch: '-a\n+b' },
  }), false);

  const text = reviewViewToText(operationView);
  assert.match(text, /Summary: npm test/);
  assert.match(text, /Target: \/repo/);
  assert.match(text, /```shell\nnpm test\n```/);
});

test('reviewViewToText renders an operation view through the default text and appendReviewViewMessage degrades to plain', () => {
  const diffView = {
    kind: 'operation' as const,
    title: '应用补丁',
    summary: 'update',
    target: 'src/example.ts',
    blocks: [{ kind: 'diff' as const, format: 'v4a' as const, text: '*** Begin Patch\n*** End Patch' }],
  };

  const text = reviewViewToText(diffView);
  assert.match(text, /Summary: update/);
  assert.match(text, /Target: src\/example\.ts/);
  assert.match(text, /\*\*\* Begin Patch/);

  const appended = appendReviewViewMessage(diffView, '请确认');
  assert.equal(appended.kind, 'plain');
  assert.match((appended as { body: string }).body, /\*\*\* Begin Patch/);
  assert.match((appended as { body: string }).body, /请确认$/);
  assert.equal(appended.title, '应用补丁');
});

test('reject IDs cannot alias approval through response normalization', () => {
  for (const id of ['approve', ' approve ']) {
    const pending = samplePendingReview();
    pending.reviewSpec.options[2].id = id;
    assert.equal(isReviewSpecValue(pending.reviewSpec), false);
    assertResolutionError(() => resolveHumanReviewResponse(pending, {
      reviewId: 'review-1', selectedOptionId: 'approve',
    }), 'invalid_response');
  }
});

test('resolveHumanReviewResponse resolves approve option and declared effects', () => {
  const resolution = resolveHumanReviewResponse(samplePendingReview(), {
    reviewId: 'review-1',
    selectedOptionId: 'approve-with-auth',
  });

  assert.deepEqual(resolution, {
    reviewId: 'review-1',
    optionId: 'approve-with-auth',
    decision: { type: 'approve' },
    effects: [{
      type: 'graph.authorize_tool_action',
      scope: 'thread',
    }],
    display: {
      label: 'Approve and authorize',
    },
  });
});

test('resolveHumanReviewResponse resolves respond input into decision and display', () => {
  const resolution = resolveHumanReviewResponse(samplePendingReview(), {
    reviewId: 'review-1',
    selectedOptionId: 'respond',
    input: { message: 'please list files first' },
  });

  assert.deepEqual(resolution, {
    reviewId: 'review-1',
    optionId: 'respond',
    decision: { type: 'respond', message: 'please list files first' },
    effects: [],
    display: {
      label: 'Respond',
      userInputMessage: 'please list files first',
    },
  });
});

function resumeOne(response: unknown) {
  return resolveHumanReviewBatchResume([samplePendingReview()], { decisions: [response] })[0];
}

test('batch resume resolves canonical responses only', () => {
  assert.deepEqual(
    resumeOne({
      reviewId: 'review-1',
      selectedOptionId: 'approve-with-auth',
    }).effects,
    [{
      type: 'graph.authorize_tool_action',
      scope: 'thread',
    }],
  );
});

test('resolveHumanReviewResponse rejects stale review responses', () => {
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'old-review',
      selectedOptionId: 'approve',
    }),
    'stale_review',
  );
});

test('batch resume rejects legacy decisions and extra response fields', () => {
  assertResolutionError(
    () => resumeOne({
      decisions: [{ type: 'approve' }],
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      reviewId: 'old-review',
      selectedOptionId: 'approve',
      decisions: [{ type: 'approve' }],
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      selectedOptionId: 'approve',
      decisions: [{ type: 'approve' }],
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      reviewId: 'review-1',
      selectedOptionId: 'approve',
      decision: { type: 'approve' },
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      reviewId: 'review-1',
      selectedOptionId: 'approve',
      effects: [],
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      type: 'human_review_response',
      reviewId: 'review-1',
      selectedOptionId: 'approve',
    }),
    'invalid_response',
  );
  assertResolutionError(
    () => resumeOne({
      reviewId: 'review-1',
      selectedOptionId: 'respond',
      input: 'please continue',
    }),
    'invalid_response',
  );
});

test('resolveHumanReviewResponse rejects unknown options', () => {
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'review-1',
      selectedOptionId: 'approve-all',
    }),
    'unknown_option',
  );
});

test('resolveHumanReviewResponse rejects missing respond input', () => {
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'review-1',
      selectedOptionId: 'respond',
    }),
    'missing_input',
  );
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'review-1',
      selectedOptionId: 'respond',
      input: { message: '   ' },
    }),
    'missing_input',
  );
});

test('resolveHumanReviewResponse rejects undeclared input keys', () => {
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'review-1',
      selectedOptionId: 'approve',
      input: { message: 'unexpected' },
    }),
    'unexpected_input',
  );
  assertResolutionError(
    () => resolveHumanReviewResponse(samplePendingReview(), {
      reviewId: 'review-1',
      selectedOptionId: 'respond',
      input: {
        message: 'ok',
        extra: true,
      },
    }),
    'unexpected_input',
  );
});

test('resolveHumanReviewResponse rejects authorization effects on non-approve options', () => {
  const pending = samplePendingReview();
  pending.reviewSpec.options.push({
    id: 'reject-with-auth',
    label: 'Reject but authorize',
    decision: { type: 'reject' },
    effects: [{
      type: 'graph.authorize_tool_action',
      scope: 'thread',
    }],
  });

  assertResolutionError(
    () => resolveHumanReviewResponse(pending, {
      reviewId: 'review-1',
      selectedOptionId: 'reject-with-auth',
    }),
    'invalid_effect',
  );
});
