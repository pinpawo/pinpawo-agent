import { observeTurn } from '../../../../services/host/src/host/residentWork';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentSessionTurnOptions } from '../../../../services/host/src/agent/chatSessionAdapter';
import type { HostTurnOutcome } from '../../../../services/host/src/agent/serverChatHandler';
import { ensureActiveTuiSession, loadTuiSessionState, saveTuiSessionState, setTuiSessionContinuation } from '../../../../services/host/src/session/tuiSessionRegistry';
import type { PetDispatchLifecycleEvent } from './contracts';
import { attributeReviewDispatch } from './dispatchContinuation';
import { readPetInvocationContext } from './petInvocationContext';

async function harness() {
  const file = join(await mkdtemp(join(tmpdir(), 'dispatch-prompt-')), 'sessions.json');
  const state = loadTuiSessionState(file);
  const original = ensureActiveTuiSession(state, 'pet', 'test-profile');
  setTuiSessionContinuation(state, original.id, {
    interruptId: 'review-1', dispatchId: 'dispatch-1', request: 'do it',
    scope: { namespace: 'channel', id: 'ch-1' }, sourceMessageId: 'original-message',
    systemPromptSections: [{ id: 'channel:collaboration', owner: 'channel', content: 'before restart' }],
    hint: { source: 'channel', instruction: 'original instruction', focus: 'original focus' },
  });
  saveTuiSessionState(state, file);
  const restored = loadTuiSessionState(file);
  const events: PetDispatchLifecycleEvent[] = [];
  const context: unknown[] = [];
  const getSession = () => restored.sessions[original.id]!;
  const deliver = async (outcome: HostTurnOutcome | Error, interruptId = 'review-1') => {
    const session = getSession();
    const observer = attributeReviewDispatch('pet', {
      sessionId: session.id, requestId: 'req-2', interruptId, continuation: session.continuation,
      persist: value => setTuiSessionContinuation(restored, session.id, value),
    }, event => events.push(event));
    if (!observer) return outcome;
    return observeTurn(observer, async runner => {
      if (outcome instanceof Error) throw outcome;
      await runner({
        setup: { input: { threadId: session.threadId, context: { systemPromptSections: [{ id: 'pet:document', content: 'pet identity' }] } } },
        emitEvent: () => {},
      } as unknown as AgentSessionTurnOptions);
      return outcome;
    }, async options => {
      context.push([readPetInvocationContext(), options.setup.input.context]);
      options.emitEvent({ type: 'message.completed', requestId: 'req-2', messageId: 'm1', role: 'assistant', text: 'reply' });
      return { status: 'completed', reply: 'reply' };
    });
  };
  return { deliver, events, context, getSession };
}

test('attributes a validated resume using the original invocation context after restart', async () => {
  const h = await harness();
  await h.deliver({ outcome: 'completed', reply: 'reply', pendingInterrupt: null });
  const answer = h.events[0]?.dispatchId;
  assert.ok(answer && answer !== 'dispatch-1' && answer !== 'req-2');
  assert.ok(h.events.every(event => event.dispatchId === answer && event.resumesDispatchId === 'dispatch-1'));
  assert.deepEqual(h.events.map(event => event.state), ['running', 'message', 'completed']);
  assert.equal(h.events.at(-1)?.reply, 'reply');
  assert.ok(h.events.every(event => event.sourceMessageId === 'original-message' && event.origin === undefined));
  assert.equal(h.getSession().continuation, undefined);
  assert.deepEqual(h.context, [[
    { petId: 'pet', dispatchId: answer, sessionId: h.getSession().id, scope: { namespace: 'channel', id: 'ch-1' } },
    {
      systemPromptSections: [
        { id: 'pet:document', content: 'pet identity' },
        { id: 'channel:collaboration', owner: 'channel', content: 'before restart' },
      ],
      hint: { source: 'channel', instruction: 'original instruction', focus: 'original focus' },
    },
  ]]);
});

test('a non-dispatched review resumes without creating a Dispatch', async () => {
  const h = await harness();
  const result = { outcome: 'completed', reply: 'reply', pendingInterrupt: null } as const;
  assert.equal(await h.deliver(result, 'other'), result);
  assert.deepEqual(h.events, []);
  assert.equal(h.getSession().continuation?.dispatchId, 'dispatch-1');
});

test('untrusted continuation data cannot grant a scope or inject an invalid hint', async () => {
  for (const invalid of [{ scope: { namespace: 'channel', id: '' } }, { hint: { instruction: 42 } }]) {
    const fixture = await harness();
    Object.assign(fixture.getSession().continuation!, invalid);
    const result = { outcome: 'completed', reply: 'reply', pendingInterrupt: null } as const;
    assert.equal(await fixture.deliver(result), result);
    assert.deepEqual(fixture.events, []);
    assert.deepEqual(fixture.context, []);
  }
});

test('an exception before Host settlement fails the answer once and preserves the original attribution', async () => {
  const h = await harness();
  const error = new Error('Host is closing.');
  await assert.rejects(h.deliver(error), cause => cause === error);
  assert.deepEqual(h.events.map(event => event.state), ['running', 'failed']);
  assert.equal(h.events[1]?.dispatchId, h.events[0]?.dispatchId);
  assert.equal(h.getSession().continuation?.dispatchId, 'dispatch-1');
});

test('waiting links the next approval to the answer Dispatch; failure stays failure', async () => {
  const h = await harness();
  const firstPending = { interruptId: 'review-1', payload: { kind: 'human_review' as const, interactions: [] } };
  const timeout = new DOMException('provider timed out', 'TimeoutError');
  const failure = { outcome: 'failed', error: timeout, pendingInterrupt: firstPending } as const;
  assert.equal(await h.deliver(failure), failure);
  assert.equal(h.events.at(-1)?.state, 'failed');
  assert.equal(h.events.at(-1)?.error, 'provider timed out');
  assert.equal(h.getSession().continuation?.dispatchId, 'dispatch-1');
  await h.deliver({ outcome: 'failed', error: new Error('unconfirmed') });
  assert.equal(h.getSession().continuation?.dispatchId, 'dispatch-1');
  const nextPending = { ...firstPending, interruptId: 'review-2' };
  const waiting = { outcome: 'waiting', pendingInterrupt: nextPending } as const;
  assert.equal(await h.deliver(waiting), waiting);
  const answer = h.events.at(-1)!.dispatchId;
  assert.equal(h.events.at(-1)?.state, 'waiting');
  assert.equal(h.getSession().continuation?.dispatchId, answer);
  assert.equal(h.getSession().continuation?.interruptId, nextPending.interruptId);
  await h.deliver({ outcome: 'interrupted', pendingInterrupt: null }, 'review-2');
  assert.equal(h.events.at(-1)?.resumesDispatchId, answer);
  assert.equal(h.events.at(-1)?.sourceMessageId, 'original-message');
  assert.equal(h.events.at(-1)?.state, 'interrupted');
  assert.equal(h.getSession().continuation, undefined);
});

test('a failed answer preserves a confirmed next interrupt for Studio without reporting success', async () => {
  const h = await harness();
  const pending = { interruptId: 'review-2', payload: { kind: 'human_review' as const, interactions: [] } };
  const failure = { outcome: 'failed', error: new Error('provider failed after the new pause'), pendingInterrupt: pending } as const;
  assert.equal(await h.deliver(failure), failure);
  const terminal = h.events.at(-1)!;
  assert.equal(terminal.state, 'failed');
  assert.equal(terminal.error, failure.error.message);
  assert.equal(h.getSession().continuation?.interruptId, pending.interruptId);
  assert.equal(h.getSession().continuation?.dispatchId, terminal.dispatchId);

  const before = h.events.length;
  await h.deliver({ outcome: 'completed', reply: 'stale', pendingInterrupt: null }, 'review-1');
  assert.equal(h.events.length, before);
  await h.deliver({ outcome: 'completed', reply: 'approved', pendingInterrupt: null }, pending.interruptId);
  assert.equal(h.events.at(-1)?.resumesDispatchId, terminal.dispatchId);
  assert.equal(h.events.at(-1)?.sourceMessageId, 'original-message');
});
