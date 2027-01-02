import assert from 'node:assert/strict';
import test from 'node:test';
import { format } from 'node:util';
import { HumanMessage } from '@langchain/core/messages';
import { buildReviewSpec, projectHumanReviewRequest } from '@pinpawo/pet-agent';
import type { HumanReviewResponse, InterruptResumeMessage } from '@pinpawo/agent-session';
import { isToolProtocolHistoryError, ServerChatHandler } from './serverChatHandler';
import { projectPendingInterrupt } from '../conversation/pendingInterruptProjection';
import { InflightRequestController } from '../inflightRequestController';
import type { ServerPeer } from '../wire/peer';
import { dispatchAgentSessionMessage } from '../wire/messageDispatcher';

function createFakePeer(
  sent: unknown[] = [],
  isConnected: () => boolean = () => true,
): ServerPeer {
  return {
    isConnected,
    send: (message) => {
      sent.push(message);
      return true;
    },
  };
}

function interruptedRuns(sent: unknown[]): string[] {
  return sent.flatMap((item) => {
    const envelope = item as { type?: string; event?: { type?: string; requestId?: string } };
    return envelope.type === 'event' && envelope.event?.type === 'run.interrupted'
      ? [envelope.event.requestId ?? '']
      : [];
  });
}

function humanReviewResponse(
  interactionId: string,
  selectedOptionId = 'approve',
  input?: HumanReviewResponse['input'],
  interruptId = 'interrupt-1',
): InterruptResumeMessage {
  return {
    type: 'interrupt.resume',
    requestId: 'req-1',
    interruptId,
    value: {
      decisions: [{
        interactionId,
        selectedOptionId,
        ...(input ? { input } : {}),
      }],
    },
  };
}

function reviewStop(
  interruptId = 'interrupt-1',
  requestId = 'req-1',
): InterruptResumeMessage {
  return {
    type: 'interrupt.resume',
    requestId,
    interruptId,
    value: { action: 'stop' },
  };
}

test('isToolProtocolHistoryError recognizes LangGraph tool history protocol failures', () => {
  assert.equal(isToolProtocolHistoryError(new Error('INVALID_TOOL_RESULTS')), true);
  assert.equal(isToolProtocolHistoryError(new Error("An assistant message with 'tool_calls' must be followed by tool messages")), true);
  assert.equal(isToolProtocolHistoryError('insufficient tool messages following tool_calls message'), true);
  assert.equal(isToolProtocolHistoryError(new Error('ordinary model error')), false);
});

for (const source of ['chat', 'host'] as const) {
  test(`${source} failure logs the existing bounded cause diagnostics once`, async (t) => {
    const logs = t.mock.method(console, 'error', () => {});
    const cause = Object.assign(new Error('private provider response'), {
      name: 'SocketError',
      code: 'UND_ERR_SOCKET',
      headers: { authorization: 'private-header' },
    });
    const error = Object.assign(new TypeError('terminated', { cause }), {
      request: { url: 'https://private.invalid/?token=value' },
    });
    const sent: unknown[] = [];
    const peer = createFakePeer(sent);
    const handler = new ServerChatHandler({
      graphService: {} as never,
      tuiSessions: {
        getActiveSessionId: () => 'sess-active',
        getChatThreadId: () => 'thread-x',
        buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
        refreshActiveSessionSummary: async () => undefined,
      } as never,
      inflightRequests: new InflightRequestController({
        emitOperation: () => undefined,
        sendControl: () => undefined,
      }),
      loadContext: async () => ({} as never),
      runAgentTurn: async () => { throw error; },
    });
    const requestId = 'request-transport-failure';
    const deps = { petId: 'pet-1' } as never;
    if (source === 'host') {
      const result = await handler.runHostTurn(peer, { requestId, message: 'continue' }, deps);
      assert.equal(result.outcome, 'failed');
      assert.equal(result.error, error);
    } else {
      await handler.handleChatRequest(peer, { type: 'chat_request', requestId, message: 'continue' }, deps);
    }

    const diagnostics = { chain: [{ name: 'TypeError' }, { name: 'SocketError', code: 'UND_ERR_SOCKET' }] };
    assert.equal(logs.mock.callCount(), 1);
    const args = logs.mock.calls[0]!.arguments as unknown[];
    assert.deepEqual(JSON.parse(args[2] as string), { requestId, diagnostics });
    const output = format(...args);
    assert.match(output, /TypeError: terminated/);
    assert.match(output, /UND_ERR_SOCKET/);
    assert.doesNotMatch(output, /private|authorization|https/);
    const errors = sent.flatMap((item) => {
      const envelope = item as { type?: string; event?: { type?: string; message?: string; diagnostics?: unknown } };
      return envelope.type === 'event' && envelope.event?.type === 'error' ? [envelope.event] : [];
    });
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.message, 'terminated');
    assert.deepEqual(errors[0]!.diagnostics, diagnostics);
  });
}

for (const switchFails of [false, true]) {
  test(`a tool protocol error ${switchFails ? 'that cannot switch' : 'switches to a new session and'} keeps the original session (#680)`, async () => {
    const sent: unknown[] = [];
    const created: string[] = [];
    const handler = new ServerChatHandler({
      graphService: {} as never,
      tuiSessions: {
        getActiveSessionId: () => 'sess-active',
        getChatThreadId: () => 'thread-x',
        buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
        refreshActiveSessionSummary: async () => undefined,
        createNewSession: (petId: string) => {
          if (switchFails) throw new Error('session store unavailable');
          created.push(petId);
          return { id: `${petId}:next` };
        },
      } as never,
      inflightRequests: new InflightRequestController({
        emitOperation: () => undefined,
        sendControl: () => undefined,
      }),
      loadContext: async () => ({} as never),
      runAgentTurn: async () => {
        throw new Error("400 An assistant message with 'tool_calls' must be followed by tool messages");
      },
    });

    await handler.handleChatRequest(createFakePeer(sent), {
      type: 'chat_request', requestId: 'request-1', message: 'continue',
    }, { petId: 'pet-1' } as never);

    const errors = sent.flatMap((item) => {
      const envelope = item as { type?: string; event?: { type?: string; code?: string; params?: unknown } };
      return envelope.type === 'event' && envelope.event?.type === 'error' ? [envelope.event] : [];
    });
    assert.equal(errors.length, 1);
    const detail = "400 An assistant message with 'tool_calls' must be followed by tool messages";
    if (switchFails) {
      assert.deepEqual(created, []);
      assert.equal(errors[0]!.code, 'history_rejected_switch_failed');
      assert.deepEqual(errors[0]!.params, { detail, reason: 'session store unavailable' });
    } else {
      assert.deepEqual(created, ['pet-1']);
      assert.equal(errors[0]!.code, 'history_rejected_session_switched');
      assert.deepEqual(errors[0]!.params, { detail });
    }
  });
}

test('local server forwards structured local attachments to the chat session', async () => {
  const peer = createFakePeer();
  let receivedRequest: unknown;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      buildChatSetup: () => ({
        graphConfig: {},
        input: { messages: [] },
      }),
      refreshActiveSessionSummary: async () => undefined,
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => undefined,
      sendControl: () => undefined,
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async (options) => {
      receivedRequest = options.request;
      return { status: 'completed', reply: 'done' };
    },
  });

  await handler.handleChatRequest(peer, {
    type: 'chat_request',
    requestId: 'request-1',
    message: 'inspect this',
    attachments: [{
      id: 'attachment-1',
      source: 'local-path',
      kind: 'directory',
      path: '/tmp/project',
      name: 'project',
    }],
  }, { petId: 'pet-1' } as never);

  assert.deepEqual(receivedRequest, {
    kind: 'user_message',
    requestId: 'request-1',
    message: 'inspect this',
    attachments: [{
      id: 'attachment-1',
      source: 'local-path',
      kind: 'directory',
      path: '/tmp/project',
      name: 'project',
    }],
  });
});

test('replacement request waits for the previous thread invocation to settle', async () => {
  const sent: unknown[] = [];
  const controls: unknown[] = [];
  const peer = createFakePeer(sent);
  let notifyFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    notifyFirstStarted = resolve;
  });
  let notifyFirstAborted!: () => void;
  const firstAborted = new Promise<void>((resolve) => {
    notifyFirstAborted = resolve;
  });
  let releaseFirst!: () => void;
  const firstReleased = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let enterSettlement!: () => void;
  let releaseSettlement!: () => void;
  const settlementEntered = new Promise<void>(resolve => { enterSettlement = resolve; });
  const settlementReleased = new Promise<void>(resolve => { releaseSettlement = resolve; });
  let replacementStarted = false;
  let closed = false;
  const handler = new ServerChatHandler({
    // The superseded run settles with nothing to continue, so it reports a
    // plain interruption.
    graphService: {
      settleAbortedRun: async () => { enterSettlement(); await settlementReleased; return null; },
      endRun: async () => { closed = true; },
    } as never,
    tuiSessions: {
      getActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      buildChatSetup: () => ({
        graphConfig: {},
        input: { messages: [] },
      }),
      refreshActiveSessionSummary: async () => undefined,
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => undefined,
      sendControl: (_peer, message) => {
        controls.push(message);
      },
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async (options) => {
      if (options.request.requestId !== 'req-old') {
        replacementStarted = true;
        return { status: 'completed', reply: 'replacement completed' };
      }
      options.onGraphStarted?.();
      notifyFirstStarted();
      const signal = options.setup.input.signal;
      assert.ok(signal);
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      options.emitEvent({
        type: 'message.delta',
        requestId: 'req-old',
        messageId: 'm-1',
        role: 'assistant',
        text: 'late stale output',
      });
      notifyFirstAborted();
      await firstReleased;
      return { status: 'interrupted', reply: '' };
    },
  });
  const deps = { petId: 'pet-1' } as never;

  const oldRun = handler.handleChatRequest(peer, {
    type: 'chat_request',
    requestId: 'req-old',
    message: 'old request',
  }, deps);
  await firstStarted;
  const replacementRun = handler.handleChatRequest(peer, {
    type: 'chat_request',
    requestId: 'req-new',
    message: 'new request',
  }, deps);
  await firstAborted;
  assert.equal(replacementStarted, false);
  assert.equal(
    sent.some((item) => JSON.stringify(item).includes('late stale output')),
    false,
  );

  releaseFirst();
  await settlementEntered;
  await new Promise<void>(resolve => setImmediate(resolve));
  const startedBeforeSettlement = replacementStarted;
  releaseSettlement();
  await Promise.all([oldRun, replacementRun]);
  assert.equal(startedBeforeSettlement, false, 'the replacement must wait until checkpoint settlement finishes');
  assert.equal(closed, false, 'a superseded request cannot close the thread');
  assert.equal(replacementStarted, true);
  // A superseded run reports once through its runtime event; there is no
  // separate control message for a finished interruption.
  assert.deepEqual(controls, []);
  assert.deepEqual(interruptedRuns(sent), ['req-old']);
});

test('run interrupt during a review resume neither supersedes nor resolves it', async () => {
  const controls: unknown[] = [];
  const sent: unknown[] = [];
  let runCount = 0;
  const fakePeer = createFakePeer(sent);
  const inflightRequests = new InflightRequestController<ServerPeer>({
    emitOperation: () => undefined,
    sendControl: (_peer, message) => {
      controls.push(message);
    },
  });
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      refreshSessionSummary: async () => {},
      readActivePendingInterrupt(this: { readSessionPendingInterrupt(): Promise<unknown> }) {
        return this.readSessionPendingInterrupt();
      },
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        }] },
      }),
      buildChatSetup: () => ({
        graphConfig: {},
        input: { messages: [] },
      }),
    } as never,
    inflightRequests,
    loadContext: async () => ({} as never),
    runAgentTurn: async () => {
      runCount += 1;
      // The review resume settles into a pending interrupt of its own.
      return { status: 'waiting' as const, pendingInterrupt: { interruptId: 'next-interrupt', payload: { kind: 'human_review' as const, reviews: [] } } };
    },
  });
  const resolution = handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );
  assert.equal(await handler.handleRunInterrupt(fakePeer, {
    type: 'run.interrupt',
    requestId: 'req-1',
  }, { petId: 'pet-1' } as never), null);

  await resolution;

  // The resume ran once. The concurrent stop request started no second run and
  // resolved nothing: it only re-announced what the checkpoint holds.
  assert.equal(runCount, 1);
  assert.deepEqual(controls, []);
  assert.deepEqual(interruptedRuns(sent), []);
});

test('run interrupt re-announces a review that became pending before the client observed it', async () => {
  const controls: unknown[] = [];
  const requests: unknown[] = [];
  const sent: unknown[] = [];
  const fakePeer = createFakePeer(sent);
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      refreshSessionSummary: async () => {},
      readActivePendingInterrupt(this: { readSessionPendingInterrupt(): Promise<unknown> }) {
        return this.readSessionPendingInterrupt();
      },
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-race',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-race',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        }] },
      }),
      buildChatSetup: () => ({
        graphConfig: {},
        input: { messages: [] },
      }),
    } as never,
    inflightRequests: new InflightRequestController<ServerPeer>({
      emitOperation: () => undefined,
      sendControl: (_peer, message) => controls.push(message),
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async (options) => {
      requests.push(options.request);
      return { status: 'waiting', pendingInterrupt: { interruptId: 'next-interrupt', payload: { kind: 'human_review' as const, reviews: [] } } };
    },
  });
  // The TUI chose run.interrupt from stale thinking state, but the active
  // checkpoint already holds the interrupt.

  const result = await handler.handleRunInterrupt(fakePeer, {
    type: 'run.interrupt',
    requestId: 'req-race',
  }, { petId: 'pet-1' } as never);

  assert.equal(result, null);
  // The Host resolves nothing on the person's behalf: a stop request is not a
  // review decision. It re-announces what is pending and the interface
  // reconciles to it.
  assert.deepEqual(requests, []);
  assert.deepEqual(controls, []);
  assert.deepEqual(interruptedRuns(sent), []);
  const announced = sent.find((item) => (
    (item as { event?: { type?: string } }).event?.type === 'interrupt.requested'
  )) as { event?: { pendingInterrupt?: { interruptId?: string } } } | undefined;
  assert.equal(announced?.event?.pendingInterrupt?.interruptId, 'interrupt-race');
});

test('a pending review read failure ends the wire request without attempting to resume', async () => {
  const sent: unknown[] = [];
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'session', threadId: 'thread' }),
      readSessionPendingInterrupt: async () => { throw new Error('State unavailable'); },
    } as never,
    inflightRequests: new InflightRequestController({ emitOperation: () => {}, sendControl: () => {} }),
  });
  const deps = { petId: 'pet-1' } as never;
  const peer = createFakePeer(sent);
  const message = reviewStop('interrupt-1', 'stop-request');
  await dispatchAgentSessionMessage(peer, JSON.stringify(message), {
    onInterruptResume: (source, input) => handler.handleInterruptResume(source, input, deps),
  });
  assert.deepEqual(sent, [{
    type: 'event',
    requestId: 'stop-request',
    event: {
      type: 'error',
      requestId: 'stop-request',
      message: 'Could not read the pending review. Your decision was not applied.',
    },
  }]);

  await assert.rejects(handler.handleInterruptResume(peer, message, deps,
    { id: 'session', threadId: 'thread' } as never, () => assert.fail('must not acknowledge a failed read')), /State unavailable/);
  assert.equal(sent.length, 1, 'HTTP pre-receipt failures stay on the HTTP path');
});

test('a review decision resume rejects a stale canonical interactionId before forwarding', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  const tuiSessions = {
    getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
    peekActiveSessionId: () => 'sess-active',
    getChatThreadId: () => 'thread-x',
    readSessionPendingInterrupt: async () => ({
      sessionId: 'sess-active',
      interruptId: 'interrupt-1',
      payload: { kind: 'human_review', reviews: [{
        id: 'review-current',
        schemaVersion: 1,
        view: { kind: 'plain', body: 'Approve?' },
        options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
      }] },
    }),
  } as never;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-old'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 0);
  assert.equal(sentEvents.length, 1);
  const event = sentEvents[0] as {
    type: string;
    event?: { type: string; requestId: string; message: string; code?: string };
  };
  assert.equal(event.type, 'event');
  assert.equal(event.event?.type, 'error');
  assert.equal(event.event?.requestId, 'req-1');
  assert.equal(event.event?.code, 'interrupt_stale');
});

test('a review decision resume consumes the matching current review once', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  let pendingInterrupt: unknown = {
    sessionId: 'sess-active',
    interruptId: 'interrupt-1',
    payload: { kind: 'human_review', reviews: [{
      id: 'review-current',
      schemaVersion: 1,
      view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
    }] },
  };
  const tuiSessions = {
    getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
    peekActiveSessionId: () => 'sess-active',
    getChatThreadId: () => 'thread-x',
    readSessionPendingInterrupt: async () => pendingInterrupt,
  } as never;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
    pendingInterrupt = null;
    return 'completed';
  };

  const message = humanReviewResponse('review-current');
  await handler.handleInterruptResume(fakePeer, message, { petId: 'pet-1' } as never);
  await handler.handleInterruptResume(fakePeer, message, { petId: 'pet-1' } as never);

  assert.equal(handleChatCalls.length, 1, 'matching review response should be forwarded once');
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    requestId: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        decisions: [{
          reviewId: 'review-current',
          selectedOptionId: 'approve',
        }],
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_decision',
    interactionId: 'review-current',
    selectedOptionId: 'approve',
    decisionCount: 1,
  });
  assert.equal(sentEvents.length, 1, 'second response should be rejected after route is consumed');
  const event = sentEvents[0] as { type: string; event?: { type: string; message: string; code?: string } };
  assert.equal(event.type, 'event');
  assert.equal(event.event?.type, 'error');
  assert.equal(event.event?.code, 'interrupt_closed');

  await handler.handleInterruptResume(
    fakePeer,
    reviewStop('interrupt-1', 'req-1'),
    { petId: 'pet-1' } as never,
  );
  assert.equal((sentEvents.at(-1) as { event?: { code?: string } }).event?.code, 'interrupt_closed');
});

test('a review decision resume keeps single-review review as batch resume shape', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  const review = {
    id: 'review-current',
    schemaVersion: 1,
    view: { kind: 'plain' as const, body: 'Approve?' },
    options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' as const } }],
  };
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [review] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 1);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    requestId: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        decisions: [{ reviewId: 'review-current', selectedOptionId: 'approve' }],
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_decision',
    interactionId: 'review-current',
    selectedOptionId: 'approve',
    decisionCount: 1,
  });
});

test('a review decision resume uses the current review from the active Session', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };

  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(sentEvents.length, 0);
  assert.equal(handleChatCalls.length, 1);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    requestId: string;
    resume?: unknown;
  };
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        decisions: [{
          reviewId: 'review-current',
          selectedOptionId: 'approve',
        }],
      },
    },
  });
});

test('a review decision resume releases a recovered review when its peer disconnects', async () => {
  let connected = false;
  const handleChatCalls: unknown[] = [];
  const fakePeer = createFakePeer([], () => connected);
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  const message = humanReviewResponse('review-current');

  await handler.handleInterruptResume(fakePeer, message, { petId: 'pet-1' } as never);
  assert.equal(handleChatCalls.length, 0);

  connected = true;
  await handler.handleInterruptResume(fakePeer, message, { petId: 'pet-1' } as never);
  assert.equal(handleChatCalls.length, 1);
});

test('buildPendingInterruptSnapshot projects the active checkpoint interrupt', () => {
  const review = {
    id: 'review-current',
    schemaVersion: 1,
    view: { kind: 'plain' as const, body: 'Approve?' },
    options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' as const } }],
  };
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        reviews: [review],
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  assert.deepEqual(handler.buildPendingInterruptSnapshot({ petId: 'pet-1' } as never, {
    sessionId: 'sess-active',
    interruptId: 'interrupt-1',
    payload: { kind: 'human_review', reviews: [review] },
  }), {
    sessionId: 'sess-active',
    pendingInterrupt: {
      interruptId: 'interrupt-1',
      payload: {
        kind: 'human_review',
        interactions: [projectHumanReviewRequest(review)],
      },
    },
  });
});

for (const reissue of ['worker', 'abort settlement']) {
  test(`a same-ID question from ${reissue} is visible and answerable immediately`, async () => {
    const review = buildReviewSpec({ id: 'review', view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] });
    const pending = { sessionId: 'session', interruptId: 'interrupt-1',
      payload: { kind: 'human_review' as const, reviews: [review] } };
    const deps = { petId: 'pet' } as never;
    const peer = createFakePeer();
    const events: string[] = [];
    const outcomes: string[] = [];
    const snapshots: Record<string, boolean> = {};
    let runs = 0;
    const handler = new ServerChatHandler({
      inflightRequests: new InflightRequestController({ emitOperation() {}, sendControl() {} }),
      graphService: { settleAbortedRun: async () => pending } as never,
      tuiSessions: {
        getActiveSession: () => ({ id: 'session', threadId: 'thread' }),
        peekActiveSessionId: () => 'session',
        readSessionPendingInterrupt: async () => pending,
        buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
        refreshSessionSummary: async () => {},
      } as never,
      loadContext: async () => ({} as never),
      publishRuntimeEvent: (_, event) => {
        events.push(event.type);
        if (event.type === 'interrupt.requested') snapshots.onReissue = visible(pending);
      },
      runReviewTurn: async (_, __, run) => {
        const result = await run();
        outcomes.push(result.outcome);
        return result;
      },
      runAgentTurn: async ({ request, emitEvent }) => {
        if (++runs === 2) return { status: 'completed', reply: 'done' };
        if (reissue === 'abort settlement') return { status: 'interrupted' };
        emitEvent({ type: 'interrupt.requested', requestId: request.requestId,
          pendingInterrupt: projectPendingInterrupt(pending) });
        return { status: 'waiting', pendingInterrupt: pending };
      },
    });
    const visible = (card: typeof pending): boolean => !!handler.buildPendingInterruptSnapshot(deps, card);
    const answer = humanReviewResponse('review');
    await handler.handleInterruptResume(peer, answer, deps, undefined, () => {
      snapshots.submitting = visible(pending);
      snapshots.otherSession = visible({ ...pending, sessionId: 'other' });
      snapshots.otherQuestion = visible({ ...pending, interruptId: 'other' });
    });
    assert.deepEqual(events, ['run.started', 'interrupt.requested']);
    assert.deepEqual(snapshots, { submitting: false, otherSession: true, otherQuestion: true, onReissue: true });
    await handler.handleInterruptResume(peer, { ...answer, requestId: 'req-2' }, deps);
    assert.deepEqual(outcomes, ['waiting', 'completed']);
    assert.ok(visible(pending), 'a settled turn cannot mask another question with the same ID');
  });
}

test('Stop forwards the matching pending form once', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  // Mirrors the checkpoint: once Stop is applied, LangGraph stops
  // reporting that interrupt, so recovery finds nothing pending afterwards.
  let stopped = false;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => (stopped ? null : {
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [
            { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
            { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
          ],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
    stopped = true;
    return 'interrupted';
  };
  await handler.handleInterruptResume(
    fakePeer,
    reviewStop('interrupt-1', 'req-1'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(sentEvents.length, 0);
  assert.equal(handleChatCalls.length, 1);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    requestId: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        action: 'stop',
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_stop',
    decisionCount: 0,
  });

  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(
    handleChatCalls.length,
    1,
    'a late decision cannot resume the stopped run',
  );
  assert.equal(sentEvents.length, 1);
  const event = sentEvents[0] as { type: string; event?: { type: string; message: string; code?: string } };
  assert.equal(event.type, 'event');
  assert.equal(event.event?.type, 'error');
  assert.equal(event.event?.code, 'interrupt_closed');
});

test('Stop targets the current review in the active Session', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [
            { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
            { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
          ],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };

  await handler.handleInterruptResume(
    fakePeer,
    reviewStop('interrupt-1', 'req-1'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(sentEvents.length, 0);
  assert.equal(handleChatCalls.length, 1);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    requestId: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        action: 'stop',
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_stop',
    decisionCount: 0,
  });
});

test('Stop closes an approve-only pending review', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  let pendingInterrupt: unknown = {
    sessionId: 'sess-active',
    interruptId: 'interrupt-1',
    payload: { kind: 'human_review', reviews: [{
      id: 'review-current',
      schemaVersion: 1,
      view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
    }] },
  };
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => pendingInterrupt,
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
    pendingInterrupt = null;
    return 'interrupted';
  };

  await handler.handleInterruptResume(
    fakePeer,
    reviewStop('interrupt-1', 'req-1'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 1);
  assert.equal(sentEvents.length, 0);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        action: 'stop',
      },
    },
  });

  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 1, 'a stopped review cannot be answered');
});

test('a review decision resume forwards canonical selected option without resolving it', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);
  const tuiSessions = {
    getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
    peekActiveSessionId: () => 'sess-active',
    getChatThreadId: () => 'thread-x',
    readSessionPendingInterrupt: async () => ({
      sessionId: 'sess-active',
      interruptId: 'interrupt-1',
      payload: { kind: 'human_review', reviews: [{
        id: 'review-current',
        schemaVersion: 1,
        view: { kind: 'plain', body: 'Need input' },
        options: [{
          id: 'respond',
          label: 'Respond',
          input: { kind: 'text', key: 'message', required: true, multiline: true },
          decision: { type: 'respond', messageInputKey: 'message' },
        }],
      }] },
    }),
  } as never;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current', 'respond', { message: '请先解释风险' }),
    { petId: 'pet-1' } as never,
  );

  assert.equal(sentEvents.length, 0);
  assert.equal(handleChatCalls.length, 1);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        decisions: [{
          reviewId: 'review-current',
          selectedOptionId: 'respond',
          input: { message: '请先解释风险' },
        }],
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_decision',
    interactionId: 'review-current',
    selectedOptionId: 'respond',
    decisionCount: 1,
  });
});

test('a review decision resume rejects canonical review response from a different active session', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  let activeSessionId = 'sess-origin';
  let switchDuringRead = true;
  const fakePeer = createFakePeer(sentEvents);
  const tuiSessions = {
    getActiveSession: () => ({ id: activeSessionId, threadId: 'thread-x' }),
    peekActiveSessionId: () => activeSessionId,
    getChatThreadId: () => 'thread-x',
    readSessionPendingInterrupt: async (_deps: unknown, session: { id: string }) => {
      assert.equal(session.id, 'sess-origin');
      await Promise.resolve();
      if (switchDuringRead) activeSessionId = 'sess-other';
      return {
        sessionId: 'sess-origin',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
            id: 'review-current',
            schemaVersion: 1,
            view: { kind: 'plain', body: 'Approve?' },
            options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
        }] },
      };
    },
  } as never;
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };

  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 0);
  assert.equal(sentEvents.length, 1);
  const event = sentEvents[0] as { type: string; event?: { type: string; message: string; code?: string } };
  assert.equal(event.type, 'event');
  assert.equal(event.event?.type, 'error');
  assert.equal(event.event?.code, 'interrupt_wrong_session');

  switchDuringRead = false;
  activeSessionId = 'sess-origin';
  await handler.handleInterruptResume(fakePeer, humanReviewResponse('review-current'), { petId: 'pet-1' } as never);
  assert.equal(handleChatCalls.length, 1);
  assert.deepEqual((handleChatCalls[0] as unknown[])[4], { id: 'sess-origin', threadId: 'thread-x' });
  assert.equal(sentEvents.length, 1);
});

test('a review decision resume forwards effect-bearing options without local authorization side effects', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const updateStateCalls: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);

  const handler = new ServerChatHandler({
    graphService: {
      updateState: async (...args: unknown[]) => {
        updateStateCalls.push(args);
      },
    } as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{
            id: 'approve-and-authorize-thread',
            label: 'Approve and authorize',
            decision: { type: 'approve' },
            effects: [{
              type: 'graph.authorize_tool_action',
              scope: 'thread',
            }],
          }],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current', 'approve-and-authorize-thread'),
    {
      petId: 'pet-1',
    } as never,
  );

  assert.equal(handleChatCalls.length, 1);
  assert.equal(updateStateCalls.length, 0);
  const forwardedMessage = (handleChatCalls[0] as unknown[])[1] as {
    kind: string;
    resume?: unknown;
  };
  const forwardedSource = (handleChatCalls[0] as unknown[])[3];
  assert.deepEqual(forwardedMessage, {
    kind: 'resume',
    requestId: 'req-1',
    resume: {
      interruptId: 'interrupt-1',
      value: {
        decisions: [{
          reviewId: 'review-current',
          selectedOptionId: 'approve-and-authorize-thread',
        }],
      },
    },
  });
  assert.deepEqual(forwardedSource, {
    type: 'review_decision',
    interactionId: 'review-current',
    selectedOptionId: 'approve-and-authorize-thread',
    decisionCount: 1,
  });
  assert.equal(
    sentEvents.some((event) =>
      Boolean(event && typeof event === 'object' && (event as {
        event?: { type?: string };
      }).event?.type === 'system.notice'),
    ),
    false,
  );
});

test('a review decision resume does not validate authorization effect context in transport', async () => {
  const handleChatCalls: unknown[] = [];
  const sentEvents: unknown[] = [];
  const updateStateCalls: unknown[] = [];
  const fakePeer = createFakePeer(sentEvents);

  const handler = new ServerChatHandler({
    graphService: {
      updateState: async (...args: unknown[]) => {
        updateStateCalls.push(args);
      },
    } as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-current',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [{
            id: 'approve-and-authorize-thread',
            label: 'Approve and authorize',
            decision: { type: 'approve' },
            effects: [{
              type: 'graph.authorize_tool_action',
              scope: 'thread',
              actionRef: { type: 'pending_action' },
              matcher: { type: 'policy_hook' },
            }],
          }],
        }] },
      }),
    } as never,
    inflightRequests: new InflightRequestController({
      emitOperation: () => {},
      sendControl: () => {},
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (handler as any).runChatRequest = async (...args: unknown[]) => {
    handleChatCalls.push(args);
  };
  await handler.handleInterruptResume(
    fakePeer,
    humanReviewResponse('review-current', 'approve-and-authorize-thread'),
    { petId: 'pet-1' } as never,
  );

  assert.equal(handleChatCalls.length, 1);
  assert.equal(updateStateCalls.length, 0);
  assert.equal(sentEvents.length, 0);
});

test('explicit Stop closes a racing review after the original run drains and publishes the settled plan', async () => {
  const sent: unknown[] = [];
  const peer = createFakePeer(sent);
  const deps = { petId: 'pet' } as never;
  const order: string[] = [];
  const plan = { items: [{ id: 'item', task: 'Issue a permit', capability: 'east', status: 'pending' }] };
  const inflightRequests = new InflightRequestController<ServerPeer>({
    emitOperation: () => {}, sendControl: () => {},
  });
  const handler = new ServerChatHandler({
    graphService: { endRun: async () => { order.push('end'); return plan; } } as never,
    tuiSessions: {
      getActiveSessionId: () => 'session', getChatThreadId: () => 'thread',
      buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
    } as never,
    inflightRequests,
    loadContext: async () => ({} as never),
    runAgentTurn: async ({ request, setup }) => {
      inflightRequests.interrupt(peer, { requestId: request.requestId });
      assert.ok(setup.input.signal?.aborted);
      order.push('drained');
      return { status: 'waiting', pendingInterrupt: {
        interruptId: 'racing', payload: { kind: 'human_review', reviews: [] },
      } };
    },
  });
  await handler.handleChatRequest(peer, { type: 'chat_request', requestId: 'stop', message: 'start' }, deps);
  assert.deepEqual(order, ['drained', 'end']);
  const events = sent.flatMap(item => (item as { event?: { type: string; plan?: unknown } }).event ?? []);
  assert.deepEqual(events.map(event => event.type), ['run.started', 'plan.updated', 'run.interrupted']);
  assert.deepEqual(events[1].plan, plan);
  assert.equal(inflightRequests.get(peer), null);
});

for (const phase of ['user-read', 'resume-read', 'context-error', 'read-error']) {
  test(`Stop before execution cannot discard a different form or mask a failure: ${phase}`, async t => {
    t.mock.method(console, 'error', () => {});
    const review = buildReviewSpec({ id: 'review', view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] });
    const pending = { sessionId: 'session', interruptId: 'interrupt-1',
      payload: { kind: 'human_review' as const, reviews: [review] } };
    const peer = createFakePeer();
    const deps = { petId: 'pet' } as never;
    const events: string[] = [];
    const inflight = new InflightRequestController<ServerPeer>({ emitOperation: () => {}, sendControl: () => {} });
    let closed = 0;
    const handler = new ServerChatHandler({
      inflightRequests: inflight,
      publishRuntimeEvent: (_, event) => events.push(event.type),
      graphService: {
        readThreadState: async () => {
          inflight.interrupt(peer);
          if (phase === 'read-error') throw new Error('read failed');
          return { messages: [], pendingInterrupt: { ...pending, interruptId: 'other' } };
        },
        endRun: async () => { closed++; return null; },
      } as never,
      tuiSessions: {
        getActiveSession: () => ({ id: 'session', threadId: 'thread' }),
        getChatThreadId: () => 'thread', getActiveSessionId: () => 'session', peekActiveSessionId: () => 'session',
        readSessionPendingInterrupt: async () => pending,
        buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
        refreshSessionSummary: async () => {}, refreshActiveSessionSummary: async () => {},
      } as never,
      loadContext: async () => {
        if (phase === 'context-error') {
          inflight.interrupt(peer);
          throw new Error('context failed');
        }
        return {} as never;
      },
    });
    if (phase === 'user-read') {
      await handler.handleChatRequest(peer, { type: 'chat_request', requestId: 'req-1', message: '继续' }, deps);
    } else await handler.handleInterruptResume(peer, humanReviewResponse('review'), deps);
    assert.equal(closed, 0);
    assert.deepEqual(events, ['run.started', phase.endsWith('error') ? 'error' : 'interrupt.requested']);
    if (phase.endsWith('error')) assert.ok(handler.buildPendingInterruptSnapshot(deps, pending));
  });
}

for (const phase of ['initial-read', 'before-root', 'internal-abort', 'drain', 'review', 'read-error', 'end-error']) {
  test(`cancel only closes a started, drained run without a review: ${phase}`, async t => {
    t.mock.method(console, 'error', () => {});
    const peer = createFakePeer();
    const inflight = new InflightRequestController<ServerPeer>({ emitOperation() {}, sendControl() {} });
    const order: string[] = [];
    const handler = new ServerChatHandler({
      inflightRequests: inflight,
      loadContext: async () => ({} as never),
      tuiSessions: {
        getChatThreadId: () => 'thread',
        buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
        createUserMessage: async () => new HumanMessage('go'),
        refreshActiveSessionSummary: async () => {},
      } as never,
      graphService: {
        readThreadState: async () => {
          if (phase === 'initial-read') inflight.disconnect(peer);
          return { messages: [], pendingInterrupt: null, currentPlan: null };
        },
        stream: async function* () {
          if (phase !== 'internal-abort') inflight.disconnect(peer);
          // A child event or an empty stream cannot establish ownership of the old turn.
          if (phase === 'before-root') yield [['child'], 'values', { runId: 'child' }];
          else yield [[], 'values', { runId: 'current' }];
          order.push('drained');
          throw new DOMException('disconnected', 'AbortError');
        },
        settleAbortedRun: async () => {
          order.push('read');
          if (phase === 'read-error') throw new Error('cannot read review');
          if (phase !== 'review') return null;
          return { interruptId: 'pending', payload: { kind: 'human_review', reviews: [buildReviewSpec({
            id: 'r', view: { kind: 'plain', body: 'Approve?' },
            options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
          })] } };
        },
        endRun: async () => {
          order.push('end');
          if (phase === 'end-error') throw new Error('cannot close run');
          return null;
        },
      } as never,
    });
    const result = await handler.runHostTurn(peer, { requestId: 'run', message: 'go' }, { petId: 'pet' } as never);
    assert.deepEqual(order, [
      ...(phase === 'initial-read' ? [] : ['drained']), 'read',
      ...(['drain', 'end-error'].includes(phase) ? ['end'] : []),
    ]);
    if (phase.endsWith('-error')) {
      assert.ok('settlementFailed' in result && result.settlementFailed);
    } else {
      assert.equal(result.outcome, phase === 'review' ? 'waiting' : 'interrupted');
    }
  });
}

test('an aborted run preserves a native review that was already pending', async () => {
  const controls: unknown[] = [];
  const sent: unknown[] = [];
  const fakePeer = createFakePeer(sent);
  let settleCalls = 0;
  const handler = new ServerChatHandler({
    graphService: {
      settleAbortedRun: async () => {
        settleCalls += 1;
        return {
          interruptId: 'interrupt-pause',
          payload: { kind: 'human_review' as const, reviews: [buildReviewSpec({ id: 'r', view: { kind: 'plain', body: 'Approve?' }, options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] })] },
        };
      },
    } as never,
    tuiSessions: {
      getActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      refreshActiveSessionSummary: async () => {},
      buildChatSetup: () => ({ graphKey: 'test', graphConfig: {}, input: { messages: [] } }),
    } as never,
    inflightRequests: new InflightRequestController<ServerPeer>({
      emitOperation: () => undefined,
      sendControl: (_peer, message) => controls.push(message),
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async () => ({ status: 'interrupted' as const }),
  });

  await handler.handleChatRequest(fakePeer, {
    type: 'chat_request',
    requestId: 'req-1',
    message: 'run something long',
  }, { actorId: 'pet-1' } as never);

  assert.equal(settleCalls, 1);
  // The cancelled run is continuable, so it is announced by id like any other
  // interrupt instead of reported as an interruption the person cannot resume.
  assert.deepEqual(interruptedRuns(sent), []);
  const announced = sent.find((item) => (
    (item as { event?: { type?: string } }).event?.type === 'interrupt.requested'
  )) as { event?: { pendingInterrupt?: { interruptId?: string; payload?: { kind?: string } } } } | undefined;
  assert.equal(announced?.event?.pendingInterrupt?.interruptId, 'interrupt-pause');
  assert.equal(announced?.event?.pendingInterrupt?.payload?.kind, 'human_review');
});

test('an aborted run with nothing to continue still reports an interruption', async () => {
  const sent: unknown[] = [];
  const fakePeer = createFakePeer(sent);
  const handler = new ServerChatHandler({
    graphService: {
      settleAbortedRun: async () => null,
      readSessionTokenUsage: () => ({ inputTokens: 100, outputTokens: 20, totalTokens: 120, scope: 'session', usageRevision: 3 }),
    } as never,
    tuiSessions: {
      getActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      refreshActiveSessionSummary: async () => {},
      buildChatSetup: () => ({ graphKey: 'test', graphConfig: {}, input: { messages: [] } }),
    } as never,
    inflightRequests: new InflightRequestController<ServerPeer>({
      emitOperation: () => undefined,
      sendControl: () => undefined,
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async () => ({ status: 'interrupted' as const }),
  });

  await handler.handleChatRequest(fakePeer, {
    type: 'chat_request',
    requestId: 'req-1',
    message: 'answer briefly',
  }, { actorId: 'pet-1' } as never);

  assert.deepEqual(interruptedRuns(sent), ['req-1']);
  const events = sent.flatMap(item => (item as { event?: { type: string; usage?: { totalTokens: number } } }).event ?? []);
  const accounting = events.findIndex(event => event.type === 'usage.updated');
  assert.ok(accounting >= 0 && accounting < events.findIndex(event => event.type === 'run.interrupted'));
  assert.equal(events[accounting].usage?.totalTokens, 120);
  assert.equal(
    sent.some((item) => (item as { event?: { type?: string } }).event?.type === 'interrupt.requested'),
    false,
    'a run that merely ended must not claim a pause',
  );
});

test('a review resolution that settles into a task pause finalizes as waiting, not interrupted', async () => {
  const controls: unknown[] = [];
  const sent: unknown[] = [];
  const fakePeer = createFakePeer(sent);
  const handler = new ServerChatHandler({
    graphService: {} as never,
    tuiSessions: {
      getActiveSession: () => ({ id: 'sess-active', threadId: 'thread-x' }),
      peekActiveSessionId: () => 'sess-active',
      getChatThreadId: () => 'thread-x',
      refreshSessionSummary: async () => {},
      readSessionPendingInterrupt: async () => ({
        sessionId: 'sess-active',
        interruptId: 'interrupt-1',
        payload: { kind: 'human_review', reviews: [{
          id: 'review-1',
          schemaVersion: 1,
          view: { kind: 'plain', body: 'Approve?' },
          options: [
            { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
            { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
          ],
        }] },
      }),
      buildChatSetup: () => ({
        graphConfig: {},
        input: { messages: [] },
      }),
    } as never,
    inflightRequests: new InflightRequestController<ServerPeer>({
      emitOperation: () => undefined,
      sendControl: (_peer, message) => controls.push(message),
    }),
    loadContext: async () => ({} as never),
    runAgentTurn: async () => ({ status: 'waiting', pendingInterrupt: { interruptId: 'next-interrupt', payload: { kind: 'human_review' as const, reviews: [] } } }),
  });

  await handler.handleInterruptResume(fakePeer, humanReviewResponse('review-1', 'reject'), { petId: 'pet-1' } as never);

  // The pause has an outcome of its own now: the adapter announced it by id
  // through interrupt.requested, so the run does not report an interruption
  // and the interface never has to infer a pause from a run ending.
  assert.deepEqual(controls, []);
  assert.deepEqual(interruptedRuns(sent), []);
});

for (const failurePoint of ['before-turn', 'runner'] as const) {
  for (const readback of failurePoint === 'runner' ? ['none', 'unavailable', 'next', 'stop-during-read'] as const : ['none'] as const) {
    test(`resume failure at ${failurePoint} with ${readback} has the same native handling with or without an observer`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const review = buildReviewSpec({
        id: 'review-1', view: { kind: 'plain', body: 'Approve?' },
        options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
      });
      const error = new Error('original failure');
      const attempts: Array<{ runs: number; reads: number; events: unknown[] }> = [];
      for (const observe of [false, true]) {
        let runs = 0;
        let reads = 0;
        const events: unknown[] = [];
        const peer = createFakePeer(events);
        const deps = { petId: 'pet-1' } as never;
        const hasNext = readback === 'next' || readback === 'stop-during-read';
        const handler = new ServerChatHandler({
          graphService: {
            settleAbortedRun: async () => {
              reads++;
              if (readback === 'unavailable') throw new Error('readback unavailable');
              if (readback === 'stop-during-read') {
                await handler.handleRunInterrupt(peer, { type: 'run.interrupt', requestId: 'req-1' }, deps);
              }
              return hasNext
                ? { interruptId: 'interrupt-2', payload: { kind: 'human_review', reviews: [review] } }
                : null;
            },
          } as never,
          tuiSessions: {
            getActiveSession: () => ({ id: 'session', threadId: 'thread' }),
            peekActiveSessionId: () => 'session',
            readSessionPendingInterrupt: async () => ({
              sessionId: 'session', interruptId: 'interrupt-1',
              payload: { kind: 'human_review', reviews: [review] },
            }),
            buildChatSetup: () => ({ graphConfig: {}, input: { messages: [] } }),
          } as never,
          inflightRequests: new InflightRequestController({ emitOperation: () => {}, sendControl: () => {} }),
          loadContext: async () => {
            if (failurePoint === 'before-turn') throw error;
            return {} as never;
          },
          runAgentTurn: async () => { runs++; throw error; },
          ...(observe ? {
            runReviewTurn: (async (_session, _request, run) => {
              const outcome = await run();
              assert.equal(outcome.outcome, 'failed');
              assert.equal(outcome.error, error);
              assert.deepEqual(outcome.pendingInterrupt,
                failurePoint === 'before-turn' || readback === 'unavailable' ? undefined : readback === 'none' ? null : {
                  interruptId: 'interrupt-2',
                  payload: { kind: 'human_review', interactions: [projectHumanReviewRequest(review)] },
                });
              return outcome;
            }) satisfies NonNullable<ConstructorParameters<typeof ServerChatHandler>[0]['runReviewTurn']>,
          } : {}),
        });
        await handler.handleInterruptResume(peer, humanReviewResponse('review-1'), deps);
        attempts.push({ runs, reads, events });
      }

      assert.deepEqual(attempts[0], attempts[1]);
      const { runs, reads, events } = attempts[0]!;
      assert.equal(runs, failurePoint === 'runner' ? 1 : 0);
      assert.equal(reads, failurePoint === 'runner' ? 1 : 0);
      const runtimeEvents = (events as Array<{ event?: { type: string; message?: string } }>).flatMap(x => x.event ?? []);
      assert.deepEqual(runtimeEvents.map(x => x.type), ['run.started', 'error']);
      assert.equal(runtimeEvents[1]?.message, error.message);
    });
  }
}
