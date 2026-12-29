import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exactAuthorization,
  type ToolAuthorizationRecord,
} from '../../../autoReview/reviewAuthorizations';
import { ReviewPolicies } from '../../../autoReview/reviewPolicies';
import { automaticGrants, createToolAuthorizationRecorder, recordToolAuthorizations } from './authorization';
import { OrchestratorState } from '../state';

test('parallel grants merge within one generation and explicit revocation still clears them', () => {
  const channel = OrchestratorState.spec.sessionToolAuthorizations.fromCheckpoint();
  const first = authorization('auto_review', '2026-07-29T00:00:00.000Z');
  const second = { ...first, toolName: 'other' };
  const upgraded = { ...first, source: 'human' as const };
  channel.update([{ generation: 'v1', records: [first] }]);
  channel.update([
    { generation: 'v1', merge: true, records: [first, second] },
    { generation: 'v1', merge: true, records: [upgraded] },
  ]);
  assert.deepEqual(channel.get(), { generation: 'v1', records: [upgraded, second] });
  channel.update([{ generation: 'v2', merge: true, records: [second] }]);
  assert.deepEqual(channel.get(), { generation: 'v2', records: [second] });
  channel.update([{ generation: 'v2', records: [] }]);
  assert.deepEqual(channel.get(), { generation: 'v2', records: [] });
});

function authorization(
  source: ToolAuthorizationRecord['source'],
  createdAt: string,
): ToolAuthorizationRecord {
  return {
    toolName: 'run_process',
    matcher: exactAuthorization({
      argv: ['npm', 'test'],
      cwd: '/repo',
    }),
    source,
    createdAt,
  };
}

test('authorization recorder persists auto-to-human upgrades without length growth', () => {
  const recorder = createToolAuthorizationRecorder([
    authorization('auto_review', '2026-07-29T00:00:00.000Z'),
  ]);

  recorder.record([
    authorization('human', '2026-07-29T00:01:00.000Z'),
  ]);

  assert.equal(recorder.snapshot().length, 1);
  assert.equal(recorder.snapshot()[0]?.source, 'human');
});

test('authorization recorder applies a batch in order', () => {
  const recorder = createToolAuthorizationRecorder([]);
  const first = authorization('auto_review', '2026-07-29T00:00:00.000Z');
  const second: ToolAuthorizationRecord = {
    toolName: 'run_process',
    matcher: exactAuthorization({
      argv: ['npm', 'run', 'build'],
      cwd: '/repo',
    }),
    source: 'auto_review',
    createdAt: '2026-07-29T00:00:01.000Z',
  };

  recorder.record([first, second]);

  assert.deepEqual(recorder.snapshot(), [first, second]);
});

test('authorization recorder does not duplicate grants', () => {
  const first = authorization('human', '2026-07-29T00:00:00.000Z');
  const recorder = createToolAuthorizationRecorder([first]);

  recorder.record([
    authorization('human', '2026-07-29T00:01:00.000Z'),
  ]);

  assert.deepEqual(recorder.snapshot(), [first]);
});

test('authorization recorder rejects an invalid batch without partial mutation', () => {
  const first = authorization('human', '2026-07-29T00:00:00.000Z');
  const recorder = createToolAuthorizationRecorder([first]);
  const second: ToolAuthorizationRecord = {
    toolName: 'run_process',
    matcher: exactAuthorization({
      argv: ['npm', 'run', 'build'],
      cwd: '/repo',
    }),
    source: 'human',
    createdAt: '2026-07-29T00:01:00.000Z',
  };

  assert.throws(
    () => recorder.record([
      second,
      { ...second, matcher: { type: 'exact', key: 'invalid' } } as never,
    ]),
    /only valid records/,
  );
  assert.deepEqual(recorder.snapshot(), [first]);
});

test('without a recorder, automatic grants are skipped but an explicit session grant fails', async () => {
  const ctx = {
    globalReviewPolicy: { mode: 'auto_authorization' as const },
    reviewCapabilities: { humanReview: true, sessionAuthorization: true },
  };
  const human = authorization('human', '2026-07-29T00:00:00.000Z');
  const assessed = [{
    toolName: human.toolName,
    authorizationMatcher: human.matcher,
    reviewPolicy: ReviewPolicies.required({ authorization: 'exact' }),
  }];
  assert.deepEqual(automaticGrants(ctx, assessed), []);
  await recordToolAuthorizations(ctx, []);
  await assert.rejects(recordToolAuthorizations(ctx, [human]), { code: 'missing_thread' });
});

test('one committed batch reports each identity once and only upgrades a pre-existing automatic grant', async () => {
  const automatic = authorization('auto_review', '2026-07-29T00:00:00.000Z');
  const human = authorization('human', '2026-07-29T00:01:00.000Z');
  const other = { ...human, toolName: 'other' };
  const recorder = createToolAuthorizationRecorder([automatic]);
  const events: unknown[] = [];
  const ctx = {
    authorization: recorder,
    emitRuntimeEvent: (event: unknown) => { events.push(event); },
  };
  await recordToolAuthorizations(ctx, [
    { ...automatic, toolName: 'other' }, human, other, human,
  ]);
  await recordToolAuthorizations(ctx, [automatic, human, other]);
  assert.deepEqual(recorder.snapshot(), [human, other]);
  const event = (name: string, toolName: string) => ({
    event: 'on_runtime_event', name, data: { toolName, matcherType: 'exact', source: 'human', scope: 'thread' },
  });
  assert.deepEqual(events, [
    event('tool_authorization_recorded', 'other'),
    event('tool_authorization_recorded', human.toolName),
    event('tool_authorization_upgraded', human.toolName),
  ]);
});

test('the recorder owns its grants independently of caller inputs and exported snapshots', () => {
  const original = authorization('auto_review', '2026-07-29T00:00:00.000Z');
  const input = structuredClone(original);
  const recorder = createToolAuthorizationRecorder([]);
  const { recorded } = recorder.record([input]);
  input.source = 'human';
  recorded[0].source = 'human';
  const snapshot = recorder.snapshot();
  snapshot[0].source = 'human';
  if (snapshot[0].matcher.type === 'exact') snapshot[0].matcher.key = 'changed';
  snapshot.length = 0;
  assert.equal(recorder.lookup(original.toolName, original.matcher), 'auto_review');
  assert.equal(recorder.lookup('other', original.matcher), undefined);
  assert.deepEqual(recorder.snapshot(), [original]);
});
