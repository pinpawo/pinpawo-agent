import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAgentSessionSnapshot,
  readHumanReviewPendingInterrupt,
} from '@pinpawo/agent-session';
import { TuiSessionController } from './sessionController';
import { ApprovalController } from '../overlays/approvalController';
import { resolveApprovalKey, createApprovalState, syncApprovalState, beginApprovalSubmission, buildApprovalViewModel } from '../overlays/approvalModel';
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
      batchSubmission: 'defer',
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

test('Reject All replaces earlier choices and the current draft with one complete submission', () => {
  const ids = ['startup', 'submit'];
  let connection!: FakeConnection;
  const controller = new TuiSessionController({
    connectionFactory: handlers => { connection = new FakeConnection(handlers); return connection; },
    requestIdFactory: () => ids.shift() ?? 'unexpected',
  });
  const overlay = new ApprovalController({ sessionController: controller, getWidth: () => 80, onChange: () => {} });
  controller.start();
  try {
    connection.open();
    connection.receive(reviewSnapshotResult('startup', ['one', 'two', 'three'].map(id => reviewSpec(id, [
      { id: 'approve', label: 'Approve', batchSubmission: 'defer' },
      { id: 'respond', label: 'Respond', batchSubmission: 'defer', input: { kind: 'text', key: 'message' } },
      { id: `deny-${id}`, label: 'Skip', batchSubmission: 'defer', rejectAll: true },
    ]))));
    overlay.sync(controller.getActionableReview(), 'ready');
    overlay.handle('submit');
    overlay.handle('next-option');
    overlay.setDraft('unsubmitted');
    const state = overlay.getState();
    assert.equal(state.phase, 'ready');
    assert.equal(state.reviewIndex, 1);
    assert.equal(state.responses[0].selectedOptionId, 'approve');
    assert.equal(state.draft, 'unsubmitted');
    assert.equal(connection.sent.length, 1);
    const hint = buildApprovalViewModel(state, 80).bottomTitle;
    assert.match(hint, /Ctrl\+G Reject All/);
    assert.match(hint, /Esc\/Ctrl\+C Stop run/);
    const shortcut = { name: 'g', ctrl: true, shift: false };
    const action = resolveApprovalKey(state, shortcut);
    assert.equal(action, 'reject-all');
    overlay.handle(action);
    overlay.handle(action);
    const submitted = overlay.getState();
    assert.equal(submitted.phase, 'resolution-sent');
    assert.deepEqual(submitted.responses, []);
    assert.equal(submitted.draft, '');
    assert.equal(resolveApprovalKey(submitted, shortcut), null);
    assert.equal(connection.sent.length, 2);
    assert.deepEqual(connection.sent.at(-1), {
      type: 'interrupt.resume', requestId: 'submit', interruptId: 'review-action',
      value: { decisions: ['one', 'two', 'three'].map(interactionId => ({
        interactionId, selectedOptionId: `deny-${interactionId}`,
      })) },
    });
  } finally {
    overlay.destroy();
    controller.stop();
  }
});

test('Stop targets only the current pending interrupt', () => {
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
      batchSubmission: 'defer',
    }]),
  ]));

  assert.deepEqual(controller.submitReviewAction({
    action: 'reject-all',
    interruptId: 'review-action',
  }), { ok: false, reason: 'stale' });
  assert.deepEqual(controller.submitReviewAction({
    action: 'stop',
    interruptId: 'other-interrupt',
  }), {
    ok: false,
    reason: 'stale',
  });
  assert.equal(connection.sent.length, 1);
  assert.deepEqual(controller.submitReviewAction({
    action: 'stop',
    interruptId: 'review-action',
  }), {
    ok: true,
  });
  assert.deepEqual(connection.sent.at(-1), {
    type: 'interrupt.resume',
    requestId: 'startup',
    interruptId: 'review-action',
    value: { action: 'stop' },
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
      batchSubmission: 'defer',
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
      batchSubmission: 'defer',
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
  assert.equal(controller.getState().session.pendingInterrupt, null);
  controller.stop();
});

for (const action of ['stop', 'approve', 'invalid'] as const) {
  test(`review ${action} ends at Host admission, not at the execution outcome`, () => {
    const requestIds = ['startup', 'submit', 'refresh', 'new-review'];
    let connection!: FakeConnection;
    const controller = new TuiSessionController({
      connectionFactory: handlers => { connection = new FakeConnection(handlers); return connection; },
      requestIdFactory: () => requestIds.shift() ?? 'unexpected',
    });
    const reviews = [reviewSpec('review-1', [{ id: 'approve', label: 'Approve', batchSubmission: 'defer' }])];
    controller.start();
    try {
      connection.open();
      connection.receive(reviewSnapshotResult('startup', reviews));
      const pending = controller.getActionableReview();
      assert.ok(pending);
      const { interruptId } = pending;
      const approval = syncApprovalState(createApprovalState(), pending);
      const escape = { name: 'escape', ctrl: false, shift: false };
      assert.equal(resolveApprovalKey(approval, escape), 'stop');
      if (action === 'stop') assert.deepEqual(controller.submitReviewAction({ action: 'stop', interruptId }), { ok: true });
      else assert.equal(controller.submitReviewResponse({ interruptId, responses: [], optionId: 'approve' }).ok, true);
      assert.equal(resolveApprovalKey(beginApprovalSubmission(approval), escape), null);
      assert.equal(controller.getState().session.activeRun, null);
      assert.equal(controller.isReviewSubmitting(), true);
      if (action !== 'invalid') {
        connection.receive(eventMessage({ type: 'run.started', requestId: 'submit', initiator: 'client' }));
        assert.equal(controller.getActionableReview(), null);
        assert.equal(controller.isReviewSubmitting(), false);
      }
      connection.receive(eventMessage({
        type: 'error', requestId: 'submit', message: 'Review could not finish.',
        ...(action === 'invalid' ? { code: 'interrupt_response_invalid' as const } : {}),
      }));
      assert.equal(controller.getState().session.activeRun, null);
      assert.equal(controller.getActionableReview()?.interruptId, action === 'invalid' ? interruptId : undefined);
      assert.equal(connection.sent.some(message => message.type === 'session.snapshot.get' && message.requestId === 'refresh'), action === 'invalid');
      if (action !== 'invalid') assert.deepEqual(controller.refreshSession(), { ok: true });
      assert.ok(controller.getState().session.timeline.some(entry =>
        entry.type === 'message' && entry.role === 'system' && entry.requestId === 'submit'));
      const refreshed = reviewSnapshotResult('refresh', reviews);
      if (refreshed.type !== 'session.snapshot.result') assert.fail('expected a snapshot');
      if (action !== 'invalid') refreshed.snapshot.session.pendingInterrupt = null;
      connection.receive(refreshed);
      assert.equal(controller.getActionableReview()?.interruptId, action === 'invalid' ? interruptId : undefined);
      if (action !== 'invalid') {
        assert.deepEqual(controller.submitReviewAction({ action: 'stop', interruptId }), { ok: false, reason: 'closed' });
        assert.deepEqual(controller.refreshSession(), { ok: true });
        const next = reviewSnapshotResult('new-review', reviews);
        if (next.type !== 'session.snapshot.result') assert.fail('expected a snapshot');
        next.snapshot.session.pendingInterrupt = { ...pending, interruptId: 'different-approval' };
        connection.receive(next);
        assert.equal(controller.getActionableReview()?.interruptId, 'different-approval');
      }
      assert.equal(connection.sent.filter(message => message.type === 'interrupt.resume').length, 1);
      assert.equal(connection.sent.filter(message => message.type === 'run.interrupt').length, 0);
    } finally {
      controller.stop();
    }
  });
}

for (const outcome of ['not-admitted', 'new-pending', 'admitted'] as const) {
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
    const reviews = [reviewSpec('review-1', [{ id: 'approve', label: 'Approve', batchSubmission: 'defer' }])];
    controller.start();
    try {
      connection.open();
      connection.receive(reviewSnapshotResult('startup', reviews));
      assert.deepEqual(controller.submitReviewAction({ action: 'stop', interruptId: 'review-action' }), { ok: true });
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
      if (outcome === 'admitted') {
        message.snapshot.session.pendingInterrupt = null;
        message.snapshot.session.activeRun = { requestId: 'submit', state: 'running', activity: 'thinking' };
      }
      connection.receive(message);
      assert.equal(controller.isReviewSubmitting(), false);
      assert.equal(controller.getActionableReview()?.interruptId,
        outcome === 'not-admitted' ? 'review-action' : outcome === 'new-pending' ? 'new-approval' : undefined);
      assert.equal(connection.sent.filter(item => item.type === 'interrupt.resume').length, 1);
      assert.equal(connection.sent.filter(item => item.type === 'run.interrupt').length, 0);
    } finally {
      controller.stop();
    }
  });
}
