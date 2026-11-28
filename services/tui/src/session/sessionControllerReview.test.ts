import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAgentSessionSnapshot,
  readHumanReviewPendingInterrupt,
} from '@pinpawo/agent-session';
import { TuiSessionController } from './sessionController';
import { resolveApprovalKey, createApprovalState, syncApprovalState, beginApprovalSubmission } from '../overlays/approvalModel';
import {
  eventMessage,
  FakeConnection,
  reviewSnapshotResult,
  reviewSpec,
} from './sessionControllerTestSupport';

test('review responses advance approved batches and send the final canonical responses', () => {
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: (handlers) => {
      connection = new FakeConnection(handlers);
      return connection;
    },
    requestIdFactory: () => 'startup',
  });
  controller.start();
  connection.open();
  connection.receive(reviewSnapshotResult('startup', [
    reviewSpec('review-1', [{
      id: 'approve-1',
      label: 'Approve first',
      batchSubmission: 'defer',
    }]),
    reviewSpec('review-2', [{
      id: 'approve-2',
      label: 'Approve second',
      batchSubmission: 'defer',
    }]),
  ]));

  const first = controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [],
    optionId: 'approve-1',
  });
  assert.equal(first.ok, true);
  assert.equal(first.ok ? first.status : null, 'advanced');
  assert.equal(connection.sent.length, 1);

  const second = controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: first.ok ? first.responses : [],
    optionId: 'approve-2',
  });
  assert.equal(second.ok, true);
  assert.equal(second.ok ? second.status : null, 'sent');
  assert.deepEqual(connection.sent.at(-1), {
    type: 'interrupt.resume',
    requestId: 'startup',
    interruptId: 'review-action',
    value: {
      decisions: [{
        interactionId: 'review-1',
        selectedOptionId: 'approve-1',
      }, {
        interactionId: 'review-2',
        selectedOptionId: 'approve-2',
      }],
    },
  });
  controller.stop();
});

test('review responses validate free text and reject stale local drafts', () => {
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: (handlers) => {
      connection = new FakeConnection(handlers);
      return connection;
    },
    requestIdFactory: () => 'startup',
  });
  controller.start();
  connection.open();
  connection.receive(reviewSnapshotResult('startup', [
    reviewSpec('review-1', [{
      id: 'respond',
      label: 'Respond',
      input: {
        kind: 'text',
        key: 'message',
        required: true,
        multiline: true,
      },
      batchSubmission: 'immediate',
    }]),
  ]));

  assert.deepEqual(controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [],
    optionId: 'respond',
    inputText: '   ',
  }), {
    ok: false,
    reason: 'input-required',
  });
  assert.deepEqual(controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [{
      interactionId: 'wrong-review',
      selectedOptionId: 'respond',
    }],
    optionId: 'respond',
    inputText: 'ship it',
  }), {
    ok: false,
    reason: 'stale',
  });

  const result = controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [],
    optionId: 'respond',
    inputText: '  needs changes  ',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(connection.sent.at(-1), {
    type: 'interrupt.resume',
    requestId: 'startup',
    interruptId: 'review-action',
    value: {
      decisions: [{
        interactionId: 'review-1',
        selectedOptionId: 'respond',
        input: { message: 'needs changes' },
      }],
    },
  });
  controller.stop();
});

test('review cancellation targets only the current pending interrupt', () => {
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: (handlers) => {
      connection = new FakeConnection(handlers);
      return connection;
    },
    requestIdFactory: () => 'startup',
  });
  controller.start();
  connection.open();
  connection.receive(reviewSnapshotResult('startup', [
    reviewSpec('review-1', [{
      id: 'approve',
      label: 'Approve',
      batchSubmission: 'immediate',
    }]),
  ]));

  assert.deepEqual(controller.cancelReview({
    interruptId: 'other-interrupt',
  }), {
    ok: false,
    reason: 'stale',
  });
  assert.deepEqual(controller.cancelReview({
    interruptId: 'review-action',
  }), {
    ok: true,
  });
  assert.deepEqual(connection.sent.at(-1), {
    type: 'interrupt.resume',
    requestId: 'startup',
    interruptId: 'review-action',
    value: { action: 'cancel' },
  });
  controller.stop();
});

test('authoritative completion snapshot closes a review rejected by the server', () => {
  const requestIds = ['startup', 'resume', 'completion'];
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: (handlers) => {
      connection = new FakeConnection(handlers);
      return connection;
    },
    requestIdFactory: () => requestIds.shift() ?? 'unexpected',
  });
  controller.start();
  connection.open();
  connection.receive(reviewSnapshotResult('startup', [
    reviewSpec('review-1', [{
      id: 'approve',
      label: 'Approve',
      batchSubmission: 'immediate',
    }]),
  ]));

  assert.equal(controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [],
    optionId: 'approve',
  }).ok, true);
  connection.receive({
    type: 'event',
    requestId: 'resume',
    event: {
      type: 'error',
      requestId: 'resume',
      message: 'review closed',
      code: 'interrupt_closed',
    },
  });
  assert.equal(
    readHumanReviewPendingInterrupt(
      controller.getState().session.pendingInterrupt,
    )?.interruptId,
    'review-action',
  );
  assert.deepEqual(connection.sent.at(-1), {
    type: 'session.snapshot.get',
    requestId: 'completion',
    timelineLimit: 100,
  });

  connection.receive({
    type: 'session.snapshot.result',
    requestId: 'completion',
    snapshot: createAgentSessionSnapshot({
      sessionId: 'chat:one',
      kind: 'chat',
      timeline: [],
      activeRun: null,
      pendingInterrupt: null,
    }),
  });

  assert.equal(controller.getState().session.pendingInterrupt, null);
  assert.equal(controller.getState().session.activeRun, null);
  controller.stop();
});

test('only a Host-started review can be interrupted', () => {
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: (handlers) => {
      connection = new FakeConnection(handlers);
      return connection;
    },
    requestIdFactory: () => 'startup',
  });
  controller.start();
  connection.open();
  connection.receive(reviewSnapshotResult('startup', [
    reviewSpec('review-1', [{
      id: 'approve',
      label: 'Approve',
      batchSubmission: 'immediate',
    }]),
  ]));

  controller.submitReviewResponse({
    interruptId: 'review-action',
    responses: [],
    optionId: 'approve',
  });
  assert.deepEqual(controller.interruptRun(), { ok: false, reason: 'review-submitting' });
  assert.equal(connection.sent.some(message => message.type === 'run.interrupt'), false);
  connection.receive(eventMessage({ type: 'run.started', requestId: 'startup', initiator: 'client' }));
  assert.deepEqual(controller.interruptRun(), { ok: true, requestId: 'startup' });
  assert.deepEqual(connection.sent.at(-1), {
    type: 'run.interrupt',
    requestId: 'startup',
  });
  assert.equal(controller.getState().session.activeRun?.state, 'interrupting');
  assert.equal(
    readHumanReviewPendingInterrupt(
      controller.getState().session.pendingInterrupt,
    )?.interruptId,
    'review-action',
  );
  controller.stop();
});

for (const action of ['cancel', 'approve', 'invalid'] as const) {
  test(`review ${action} only becomes actionable again for a validation error`, () => {
    const requestIds = ['startup', 'submit', 'refresh', 'new-review'];
    let connection!: FakeConnection;
    const controller = new TuiSessionController({
      connectionFactory: handlers => { connection = new FakeConnection(handlers); return connection; },
      requestIdFactory: () => requestIds.shift() ?? 'unexpected',
    });
    const reviews = [reviewSpec('review-1', [{ id: 'approve', label: 'Approve', batchSubmission: 'immediate' }])];
    controller.start();
    try {
      connection.open();
      connection.receive(reviewSnapshotResult('startup', reviews));
      const pending = controller.getActionableReview();
      assert.ok(pending);
      const { interruptId } = pending;
      const approval = syncApprovalState(createApprovalState(), pending);
      const escape = { name: 'escape', ctrl: false, shift: false };
      assert.equal(resolveApprovalKey(approval, escape), 'cancel');
      if (action === 'cancel') assert.deepEqual(controller.cancelReview({ interruptId }), { ok: true });
      else assert.equal(controller.submitReviewResponse({ interruptId, responses: [], optionId: 'approve' }).ok, true);
      assert.equal(resolveApprovalKey(beginApprovalSubmission(approval), escape), null);
      if (action === 'approve') {
        connection.receive(eventMessage({ type: 'run.started', requestId: 'submit', initiator: 'client' }));
      }
      connection.receive(eventMessage({
        type: 'error', requestId: 'submit', message: 'Review could not finish.',
        ...(action === 'invalid' ? { code: 'interrupt_response_invalid' as const } : {}),
      }));
      assert.equal(controller.getState().session.activeRun, null);
      assert.equal(controller.getActionableReview()?.interruptId, action === 'invalid' ? interruptId : undefined);
      assert.ok(connection.sent.some(message => message.type === 'session.snapshot.get' && message.requestId === 'refresh'));
      connection.receive(reviewSnapshotResult('refresh', reviews));
      assert.equal(controller.getState().session.pendingInterrupt?.interruptId, interruptId);
      assert.equal(controller.getActionableReview()?.interruptId, action === 'invalid' ? interruptId : undefined);
      assert.equal(controller.getReviewFailure(), action === 'invalid' ? null : 'Review could not finish.');
      if (action !== 'invalid') {
        assert.deepEqual(controller.cancelReview({ interruptId }), { ok: false, reason: 'closed' });
        assert.deepEqual(controller.submitChat('new input'), { ok: false, reason: 'busy' });
        assert.deepEqual(controller.refreshSession(), { ok: true });
        const next = reviewSnapshotResult('new-review', reviews);
        assert.equal(next.type, 'session.snapshot.result');
        if (next.type !== 'session.snapshot.result') assert.fail('expected a snapshot');
        next.snapshot.session.pendingInterrupt = { ...pending, interruptId: 'different-approval' };
        connection.receive(next);
        assert.equal(controller.getActionableReview()?.interruptId, 'different-approval');
        assert.equal(controller.getReviewFailure(), null);
      }
      assert.equal(connection.sent.filter(message => message.type === 'interrupt.resume').length, 1);
      assert.equal(connection.sent.filter(message => message.type === 'run.interrupt').length, 0);
    } finally {
      controller.stop();
    }
  });
}

for (const outcome of ['same-pending', 'new-pending', 'still-admitted'] as const) {
  test(`reconnect reconciles a submitted review with ${outcome} without replaying it`, () => {
    const requestIds = ['startup', 'submit', 'reconnect'];
    const timers = new Set<() => void>();
    let connection!: FakeConnection;
    const controller = new TuiSessionController({
      connectionFactory: handlers => { connection = new FakeConnection(handlers); return connection; },
      requestIdFactory: () => requestIds.shift() ?? 'unexpected',
      snapshotTimeoutMs: null,
      setTimer: callback => {
        timers.add(callback);
        return callback as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: handle => { timers.delete(handle as unknown as () => void); },
    });
    const reviews = [reviewSpec('review-1', [{ id: 'approve', label: 'Approve', batchSubmission: 'immediate' }])];
    controller.start();
    try {
      connection.open();
      connection.receive(reviewSnapshotResult('startup', reviews));
      assert.deepEqual(controller.cancelReview({ interruptId: 'review-action' }), { ok: true });
      connection.close();
      assert.equal(timers.size, 1);
      const reconnect = timers.values().next().value!;
      timers.delete(reconnect);
      reconnect();
      connection.open();
      const message = reviewSnapshotResult('reconnect', reviews);
      if (message.type !== 'session.snapshot.result') assert.fail('expected a snapshot');
      if (outcome === 'new-pending') {
        message.snapshot.session.pendingInterrupt!.interruptId = 'new-approval';
      }
      if (outcome === 'still-admitted') {
        message.snapshot.session.activeRun = { requestId: 'submit', state: 'running', activity: 'thinking' };
      }
      connection.receive(message);
      if (outcome === 'same-pending') {
        assert.match(controller.getReviewFailure() ?? '', /outcome could not be confirmed/);
        assert.equal(controller.getActionableReview(), null);
        assert.equal(controller.getState().session.pendingInterrupt?.interruptId, 'review-action');
        assert.deepEqual(controller.cancelReview({ interruptId: 'review-action' }), { ok: false, reason: 'closed' });
      } else if (outcome === 'new-pending') {
        assert.equal(controller.getActionableReview()?.interruptId, 'new-approval');
      } else {
        assert.deepEqual(controller.interruptRun(), { ok: false, reason: 'review-submitting' });
      }
      assert.equal(connection.sent.filter(item => item.type === 'interrupt.resume').length, 1);
      assert.equal(connection.sent.filter(item => item.type === 'run.interrupt').length, 0);
    } finally {
      controller.stop();
    }
  });
}
