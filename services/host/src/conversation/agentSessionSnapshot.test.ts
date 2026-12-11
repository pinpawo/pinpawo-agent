import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionSnapshot } from '@pinpawo/agent-session';
import { buildHostSessionSnapshot, readHostTimelinePage } from './agentSessionSnapshot';
import { readHostPackageVersion } from '../packageVersion';
import type { ServerDeps } from '../serverTypes';
import { createTestModelServerDeps } from '../testing/modelProfiles';
import type { TuiCheckpointMessage } from './transcriptProjection';

test('buildHostSessionSnapshot returns a native HostSession snapshot', () => {
  const snapshot = buildHostSessionSnapshot({
    sessionId: 'chat:pet-a',
    kind: 'chat',
    messages: [
      { id: 'human-1', role: 'user', text: 'hello', createdAt: '2026-06-01T01:00:00.000Z' },
      { role: 'assistant', text: 'hi', deliverables: [{ uri: 'https://example.test/result', title: 'Result' }] },
    ],
    deps: {
      ...createTestModelServerDeps({ contextWindowTokens: 32000 }),
      runtimeConfig: {
        workdir: '/tmp/work',
        workspace: {
          id: 'workspace-test',
          name: 'Workspace Test',
          rootPath: '/tmp/work',
        },
        stateRoot: '/tmp/work/.pinpawo',
        sessionRoot: '/tmp/work/.pinpawo/sessions',
        petsDir: '/tmp/work/.pinpawo/pets',
        checkpointPath: '/tmp/work/.pinpawo/checkpoints.json',
        tuiCheckpointPath: '/tmp/work/.pinpawo/checkpoints-tui.json',
        tuiSessionPath: '/tmp/work/.pinpawo/tui-sessions.json',
      },
    },
    requiredInputModalities: ['text', 'image'],
    sessionTokenUsage: {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      source: 'provider',
      scope: 'session',
    },
    pendingInterrupt: {
      sessionId: 'chat:pet-a',
      pendingInterrupt: {
        interruptId: 'interrupt-1',
        payload: {
          kind: 'human_review',
          interactions: [{
            interactionId: 'review-1',
            schemaVersion: 2,
            view: { kind: 'plain', body: 'Approve?' },
            options: [{
              id: 'approve',
              label: 'Approve',
              batchSubmission: 'immediate',
            }],
          }],
        },
      },
    },
    currentPlan: {
      items: [{
        id: 'delegation-1',
        capability: 'explore',
        task: 'Inspect the repository',
        status: 'active',
      }],
    },
  });

  assert.equal(snapshot.version, 5);
  assert.equal(snapshot.session.sessionId, 'chat:pet-a');
  assert.deepEqual(snapshot.session.timeline.map((entry) => [entry.id, entry.type, entry.type === 'message' ? entry.role : '']), [
    // The checkpoint message id is the entry id live events also use.
    ['human-1', 'message', 'user'],
    ['message:1:assistant', 'message', 'assistant'],
  ]);
  assert.equal(
    snapshot.session.timeline[0]?.type === 'message' ? snapshot.session.timeline[0].createdAt : undefined,
    '2026-06-01T01:00:00.000Z',
  );
  assert.ok(parseAgentSessionSnapshot(JSON.parse(JSON.stringify(snapshot))));
  assert.deepEqual(snapshot.session.timeline[1]?.type === 'message'
    ? snapshot.session.timeline[1].deliverables : undefined, [{ uri: 'https://example.test/result', title: 'Result' }]);
  assert.equal(snapshot.session.activeRun, null);
  assert.equal(
    snapshot.session.pendingInterrupt?.payload.kind === 'human_review'
      ? snapshot.session.pendingInterrupt.payload.interactions[0]?.interactionId
      : null,
    'review-1',
  );
  assert.deepEqual(snapshot.session.currentPlan, {
    items: [{
      id: 'delegation-1',
      capability: 'explore',
      task: 'Inspect the repository',
      status: 'active',
    }],
  });
  assert.equal(snapshot.session.runtime?.hostVersion, readHostPackageVersion());
  assert.equal(snapshot.session.runtime?.model, 'test-model');
  assert.equal(snapshot.session.runtime?.modelProfileId, 'test-profile');
  assert.deepEqual(
    snapshot.session.runtime?.requiredInputModalities,
    ['text', 'image'],
  );
  assert.equal(snapshot.session.runtime?.modelProfileCompatible, false);
  assert.equal(snapshot.session.runtime?.contextWindow, 32000);
  assert.equal(snapshot.session.runtime?.contextCompactionWatermarkTokens, 24000);
  assert.equal(snapshot.session.runtime?.cwd, '/tmp/work');
  assert.equal(snapshot.session.runtime?.workspaceId, 'workspace-test');
  assert.equal(snapshot.session.runtime?.workspaceName, 'Workspace Test');
  assert.equal(snapshot.session.runtime?.workspaceRoot, '/tmp/work');
  assert.deepEqual(snapshot.session.sessionTokenUsage, {
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    contextWindow: 32000,
    source: 'provider',
    scope: 'session',
  });
});

test('buildHostSessionSnapshot preserves an in-flight running request', () => {
  const snapshot = buildHostSessionSnapshot({
    sessionId: 'chat:pet-a',
    kind: 'chat',
    messages: [],
    deps: {
      ...createTestModelServerDeps(),
      runtimeConfig: {
        workdir: '/tmp/work',
        workspace: {
          id: 'workspace-test',
          name: 'Workspace Test',
          rootPath: '/tmp/work',
        },
        stateRoot: '/tmp/work/.pinpawo',
        sessionRoot: '/tmp/work/.pinpawo/sessions',
        petsDir: '/tmp/work/.pinpawo/pets',
        checkpointPath: '/tmp/work/.pinpawo/checkpoints.json',
        tuiCheckpointPath: '/tmp/work/.pinpawo/checkpoints-tui.json',
        tuiSessionPath: '/tmp/work/.pinpawo/tui-sessions.json',
      },
    },
    activeRun: {
      requestId: 'req-live',
      state: 'running',
      activity: 'thinking',
      startedAt: 1_700_000_000_000,
    },
  });

  assert.deepEqual(snapshot.session.activeRun, {
    requestId: 'req-live',
    state: 'running',
    activity: 'thinking',
    startedAt: 1_700_000_000_000,
  });
  assert.equal(snapshot.session.pendingInterrupt, null);
  assert.ok(parseAgentSessionSnapshot(JSON.parse(JSON.stringify(snapshot))));
});

test('buildHostSessionSnapshot keeps only the live run\'s unanswered tool calls open', () => {
  const call = (id: string) => ({ id, name: 'delegate_capability', args: { briefing: id }, status: 'running' as const });
  const deps = { petId: 'pet-a', ...createTestModelServerDeps(), runtimeConfig: { workdir: '/tmp/work',
    stateRoot: '/tmp/work/.pinpawo' } } as unknown as ServerDeps;
  const statuses = (messages: TuiCheckpointMessage[], activeRun: Parameters<typeof buildHostSessionSnapshot>[0]['activeRun']) => {
    const snapshot = buildHostSessionSnapshot({ sessionId: 'chat:pet-a', kind: 'chat', messages, deps, activeRun });
    assert.ok(parseAgentSessionSnapshot(JSON.parse(JSON.stringify(snapshot))));
    return snapshot.session.timeline.flatMap(entry => entry.type === 'message' ? entry.toolCalls?.map(c => c.status) ?? [] : []);
  };
  const live = { requestId: 'r', state: 'running', activity: 'using_tool', startedAt: 1 } as const;
  const current = [
    { role: 'user' as const, text: 'Go.', runId: 'run-1' },
    { role: 'assistant' as const, text: '', toolCalls: [call('first')], runId: 'run-1' },
    { role: 'assistant' as const, text: 'Starting.', toolCalls: [call('second')], runId: 'run-1' },
  ];
  assert.deepEqual(statuses(current, null), ['interrupted', 'interrupted']);
  assert.deepEqual(statuses(current, live), ['running', 'running']);
  // An earlier run's call is not the live run's, however recent: the new run has called nothing yet.
  const later = [...current, { role: 'user' as const, text: 'Next.', runId: 'run-2' }];
  assert.deepEqual(statuses(later, live), ['interrupted', 'interrupted']);
});

test('buildHostSessionSnapshot windows the timeline without cutting into an open run', () => {
  const deps = { petId: 'pet-a', ...createTestModelServerDeps(), runtimeConfig: { workdir: '/tmp/work',
    stateRoot: '/tmp/work/.pinpawo' } } as unknown as ServerDeps;
  const messages: TuiCheckpointMessage[] = [
    { id: 'u-1', role: 'user', text: 'First.' },
    { id: 'a-1', role: 'assistant', text: 'Done.' },
    { id: 'u-2', role: 'user', text: 'Second.', runId: 'run-2' },
    { id: 'a-2', role: 'assistant', text: '', runId: 'run-2',
      toolCalls: [{ id: 'call', name: 'delegate_capability', args: {}, status: 'running' }] },
    { id: 'a-3', role: 'assistant', text: 'Working.', runId: 'run-2' },
  ];
  const window = (activeRun: Parameters<typeof buildHostSessionSnapshot>[0]['activeRun']) => {
    const { session } = buildHostSessionSnapshot({
      sessionId: 'chat:pet-a', kind: 'chat', messages, deps, activeRun, timelineLimit: 1,
    });
    assert.ok(parseAgentSessionSnapshot(JSON.parse(JSON.stringify({ version: 5, session }))));
    return [session.timeline.map(entry => entry.id), session.timelineWindow];
  };
  assert.deepEqual(window(null), [['a-3'], { omitted: 4 }]);
  // A live run reaches back to the user message that started it.
  assert.deepEqual(window({ requestId: 'r', state: 'running', activity: 'using_tool', startedAt: 1 }),
    [['u-2', 'a-2', 'a-3'], { omitted: 2 }]);
});

test('Host runtime snapshot preserves native PDF modality through the session parser', () => {
  const snapshot = buildHostSessionSnapshot({
    sessionId: 'chat:pdf', kind: 'chat', messages: [],
    deps: {
      ...createTestModelServerDeps({ inputModalities: ['text', 'file'] }),
      runtimeConfig: {
        workdir: '/tmp/work', stateRoot: '/tmp/work/.pinpawo',
        sessionRoot: '/tmp/work/.pinpawo/sessions',
        petsDir: '/tmp/work/.pinpawo/pets',
        checkpointPath: '/tmp/work/.pinpawo/checkpoints.json',
        tuiCheckpointPath: '/tmp/work/.pinpawo/checkpoints-tui.json',
        tuiSessionPath: '/tmp/work/.pinpawo/tui-sessions.json',
      },
    },
    requiredInputModalities: ['text', 'file'],
  });
  assert.deepEqual(snapshot.session.runtime?.inputModalities, ['text', 'file']);
  assert.equal(snapshot.session.runtime?.modelProfileCompatible, true);
  assert.deepEqual(parseAgentSessionSnapshot(JSON.parse(JSON.stringify(snapshot)))?.session.runtime?.inputModalities,
    ['text', 'file']);
});

test('history pages are chronological and disjoint from the live snapshot tail', () => {
  const messages: TuiCheckpointMessage[] = Array.from({ length: 601 }, (_, i) => ({
    id: `entry+${i}`, role: 'user', text: 'History fixture',
  }));
  const ids: string[] = [];
  let cursor = 'entry+501';
  let omitted: number;
  do {
    const page = readHostTimelinePage(messages, false, cursor, 100);
    assert.ok(page.entries.length <= 100);
    assert.ok(page.entries.every(entry => entry.id !== cursor));
    cursor = page.entries[0]!.id;
    ids.unshift(...page.entries.map(entry => entry.id));
    omitted = page.omitted;
  } while (omitted);
  assert.deepEqual(ids, messages.slice(0, 501).map(message => message.id));
  assert.deepEqual(readHostTimelinePage(messages, false, ids[0]!, 100), { entries: [], omitted: 0 });
  assert.throws(() => readHostTimelinePage(messages, false, 'unknown', 100), { code: 'history_cursor_unavailable' });
  assert.throws(() => readHostTimelinePage([...messages, messages[0]!], false, ids[0]!, 100), { code: 'history_cursor_unavailable' });
  assert.throws(() => readHostTimelinePage(messages, false, ids[0]!, 501), RangeError);
});
