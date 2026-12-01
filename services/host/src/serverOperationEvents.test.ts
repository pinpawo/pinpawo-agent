import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configureInflightOperationRegistry,
  createInflightOperationRun,
} from './inflightOperationRun';
import {
  projectToolOperationEvent,
  isHumanReviewInterruptError,
} from './serverOperationEvents';
import { createOperationRegistryFromToolkits } from './events/operationRegistry';
import { createFilesToolkit } from './toolkits/files';
import { createGitToolkit } from './toolkits/git';
import { createShellToolkit } from './toolkits/shell';
import { PosixShellRS } from './toolkits/shellRS';
import { buildReviewSpec } from '@pinpawo/pet-agent';

test('serialized review batches are interrupted and hide internal error JSON', () => {
  const batch = [{ id: 'interrupt', value: { kind: 'review_batch', reviews: [{
    kind: 'review', review: buildReviewSpec({ id: 'write', view: { kind: 'plain', body: 'Write?' }, options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] }),
  }] } }];
  for (const error of [batch, JSON.stringify(batch), { interrupts: batch }, { __interrupt__: batch }]) {
    const event = projectToolOperationEvent({
      run: createInflightOperationRun('request'),
      payload: { event: 'on_tool_error', name: 'delegate_capability', error },
      log: () => {},
    });
    assert.equal(event.phase, 'interrupted');
    assert.equal(event.raw?.error, undefined);
  }
  assert.equal(isHumanReviewInterruptError('[{"value":{"kind":"review_batch","reviews":[]}}]'), false);
  assert.equal(isHumanReviewInterruptError('ordinary tool error'), false);
});

const sharedShell = new PosixShellRS();
const localToolOperationRegistry = createOperationRegistryFromToolkits([
  createFilesToolkit(),
  createShellToolkit({ shell: sharedShell }),
  createGitToolkit({ shell: sharedShell }),
]);

test('projectToolOperationEvent projects a normal tool event', () => {
  const run = createInflightOperationRun('req-1');
  configureInflightOperationRegistry(run, localToolOperationRegistry);

  const event = projectToolOperationEvent({
    run,
    payload: {
      event: 'on_tool_start',
      name: 'read_file',
      input: { path: 'README.md' },
    },
    log: () => undefined,
  });

  assert.equal(event.phase, 'started');
  assert.equal(event.operation.kind, 'files.read_file');
});

test('projectToolOperationEvent maps human review tool errors to interrupted operations', () => {
  const run = createInflightOperationRun('req-1');

  const started = projectToolOperationEvent({
    run,
    payload: {
      event: 'on_tool_start',
      name: 'run_shell',
      input: { command: 'git status' },
    },
    log: () => undefined,
  });
  const interrupted = projectToolOperationEvent({
    run,
    payload: {
      event: 'on_tool_error',
      name: 'run_shell',
      error: {
        interrupts: [{
          value: {
            kind: 'review',
            review: {
              id: 'review-1',
              schemaVersion: 1,
              view: { kind: 'plain', body: 'Approve?' },
              options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
            },
          },
        }],
      },
    },
    log: () => undefined,
  });

  assert.equal(interrupted.phase, 'interrupted');
  assert.equal(interrupted.operation.id, started.operation.id);
  assert.equal(interrupted.raw?.input, undefined);
});

test('isHumanReviewInterruptError accepts LangGraph interrupt shapes', () => {
  assert.equal(isHumanReviewInterruptError({
    __interrupt__: [{
      value: {
        kind: 'review',
        review: {
          id: 'review-1',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        },
        pendingAction: {
          actionId: 'call-1',
          toolName: 'run_shell',
          args: { command: 'git status' },
        },
      },
    }],
  }), true);
  assert.equal(isHumanReviewInterruptError({
    __interrupt__: [{
      value: {
        kind: 'review',
      },
    }],
  }), false);
  assert.equal(isHumanReviewInterruptError(new Error('plain failure')), false);
});
