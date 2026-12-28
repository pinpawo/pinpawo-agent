import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalState } from '../overlays/approvalModel';
import { resolveGlobalInterruptAction } from './globalInterrupt';

test('global Ctrl+C stops a pending or active run and exits on a second interrupt', () => {
  assert.equal(resolveGlobalInterruptAction({
    approval: approvalState('ready'),
    activeRun: null,
  }), 'stop-review-run');
  assert.equal(resolveGlobalInterruptAction({
    approval: approvalState('resolution-sent'),
    activeRun: {
      requestId: 'review',
      state: 'running',
      activity: 'thinking',
    },
  }), 'interrupt-run');
  assert.equal(resolveGlobalInterruptAction({
    approval: approvalState('resolution-sent'),
    activeRun: {
      requestId: 'review',
      state: 'interrupting',
    },
  }), 'exit');
  assert.equal(resolveGlobalInterruptAction({
    approval: approvalState('resolution-sent'), activeRun: null,
  }), 'wait');
  assert.equal(resolveGlobalInterruptAction({
    approval: { phase: 'closed' },
    activeRun: {
      requestId: 'run',
      state: 'running',
      activity: 'streaming',
    },
  }), 'interrupt-run');
  assert.equal(resolveGlobalInterruptAction({
    approval: { phase: 'closed' },
    activeRun: {
      requestId: 'run',
      state: 'interrupting',
    },
  }), 'exit');
  assert.equal(resolveGlobalInterruptAction({
    approval: { phase: 'closed' },
    activeRun: null,
  }), 'exit');
});

function approvalState(phase: 'ready' | 'resolution-sent') {
  return {
    phase,
    pendingInterrupt: {
      interruptId: 'interrupt-1',
      payload: { kind: 'human_review', interactions: [] },
    },
    reviewIndex: 0,
    responses: [],
    selectedIndex: 0,
    contentOffset: 0,
    draft: '',
    submissionFrame: 0,
  } satisfies ApprovalState;
}
