// Keep one Host alive across submissions. A new process per answer cannot
// detect a stale in-memory ID, or inspect the snapshot while a run is active.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCapabilityExecutions, type PendingInterrupt } from '@pinpawo/pet-agent';
import { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import { loadAgentContext } from '../../../../services/host/src/contextLoader';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { createChatHostHandlers } from '../../../../services/host/src/serverHandlers';
import { createChatHostDepsStore } from '../../../../services/host/src/serverTypes';
import { ResidentPetCoordinator } from '../../../../services/host/src/host/residentPetCoordinator';
import { PetSessionReviewRefusedError } from '../../../../services/host/src/host/contracts';
import { answerSession } from './answer-host';
import { continuityFixture, events } from './continuity-fixture';

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export async function run() {
  const [, , , , dir, scenario] = process.argv;
  const admission = scenario === 'live-admission';
  const solo = scenario.includes('solo');
  const threadId = 'live';
  const context = latch(), entered = latch(), tool = latch();
  const { registry, models } = continuityFixture({
    dir, scenario: 'review-' + scenario, phase: 'live',
    ...(admission && { wait: tool.wait, onStart: entered.release }),
  });
  const graph = new HostGraphService();
  const setup = {
    registry, graphConfig: { models, checkpoint: new FileSaver(join(dir, 'state.json')) },
    input: { threadId, messages: [], globalReviewPolicy: { mode: 'require_authorization' as const } },
    interfaceContext: { kind: 'tui' as const, threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
  };
  const { deps, tuiSessions, session, peer } = answerSession(dir, setup, graph);
  const read = () => graph.readThreadState(setup);
  const coordinator = new ResidentPetCoordinator({
    readSettledState: async () => (await read()).pendingInterrupt ? 'waiting' : 'open',
  });
  const forms: { id: string; size: number }[] = [], outcomes: string[] = [];
  let admitted = 0;
  const host = createChatHostHandlers(createChatHostDepsStore(deps), {
    tuiSessions, chatGraphService: graph,
    loadContext: async pet => {
      if (admission && admitted === 1) await context.wait;
      return loadAgentContext(pet);
    },
    publishRuntimeEvent(_, event) {
      if (event.type === 'interrupt.requested') forms.push({
        id: event.pendingInterrupt.interruptId, size: event.pendingInterrupt.payload.interactions.length,
      });
    },
    runReviewTurn: async (_, __, execute) => {
      const result = await execute();
      outcomes.push(result.outcome);
      return result;
    },
  });
  const snapshot = async () => (await host.readSessionSnapshot(session.id)).session;
  const submit = (pending: PendingInterrupt, remember = false) => coordinator.submitReviewAnswer(admit =>
    host.resumeSessionInterrupt(peer, session.id, {
      type: 'interrupt.resume', requestId: randomUUID(), interruptId: pending.interruptId,
      value: { decisions: pending.payload.reviews.map(r => ({
        interactionId: r.id,
        selectedOptionId: remember && r.options.some(o => o.id === 'remember') ? 'remember' : 'approve',
      })) },
    }, error => {
      if (error) throw new PetSessionReviewRefusedError('review_closed', error);
      admitted++;
      admit();
    }));
  const failures = new Set<string>();
  const check = (ok: unknown, reason: string) => { if (!ok) failures.add(reason); };
  const details: Record<string, unknown> = {};
  const writes = () => events(dir).filter(e => e.kind === 'write');
  try {
    const start = await host.runHostTurn(peer, {
      requestId: randomUUID(), message: solo ? '办理东仓凭证。' : '北仓和东仓各办理一份凭证。',
    }, session.id);
    const first = (await read()).pendingInterrupt;
    assert.ok(start.outcome === 'waiting' && first && first.payload.reviews.length === (solo ? 1 : 2));
    check(forms.length === 1 && forms[0].id === first.interruptId && forms[0].size === first.payload.reviews.length
      && (await snapshot()).pendingInterrupt?.interruptId === first.interruptId && !writes().length, 'initial-form');
    if (admission) {
      // Observe a reconnect after acceptance but before the Root starts.
      const { completion } = await submit(first);
      const before = await snapshot();
      details.afterAck = before.pendingInterrupt ? 'waiting' : before.activeRun?.state;
      details.sameCard = before.pendingInterrupt?.interruptId === first.interruptId;
      check(!before.pendingInterrupt && before.activeRun?.state === 'running', 'accepted-form-visible');
      try {
        const duplicate = await submit(first);
        context.release();
        tool.release();
        await duplicate.completion;
      } catch (error) {
        if (!(error instanceof PetSessionReviewRefusedError)) throw error;
        details.duplicate = error.code;
      }
      check(details.duplicate === 'session_busy' && admitted === 1, 'double-admission');
      context.release();
      await Promise.race([entered.wait, completion]);
      const during = await snapshot();
      details.inTool = during.pendingInterrupt ? 'waiting' : during.activeRun?.state;
      check(!during.pendingInterrupt && during.activeRun?.state === 'running', 'stale-in-tool');
      tool.release();
      await completion;
      try {
        await (await submit(first)).completion;
      } catch (error) {
        if (!(error instanceof PetSessionReviewRefusedError)) throw error;
        details.replay = error.code;
      }
      check(details.replay === 'review_closed' && admitted === 1, 'accepted-replay');
    } else {
      // Re-asking after a failed authorization can reuse the native address.
      // The UI must see the current public form, never the original one.
      const east = first.payload.reviews.find(r => r.options.some(o => o.id === 'remember'));
      assert.ok(east);
      const group = first.groups?.find(g => solo || east.id.startsWith(g.interruptId + '/'));
      assert.ok(group);
      let form = first;
      let visible = 0;
      for (let i = 0; i < 2; i++) {
        const count = forms.length;
        await (await submit(form, true)).completion;
        const pending = (await read()).pendingInterrupt;
        const card = (await snapshot()).pendingInterrupt;
        check(writes().map(w => w.desk).join() === (solo ? '' : 'north'), 'wrong-intermediate-write');
        check(pending && !forms.slice(0, count).some(f => f.id === pending.interruptId)
          && pending.payload.reviews.length === 1
          && pending.groups?.[0]?.interruptId === group.interruptId
          && pending.payload.reviews[0].id === group.reviewIds[0], 'wrong-pending');
        if (!pending || card?.interruptId !== pending.interruptId || card.payload.interactions.length !== 1
          || forms.length !== count + 1 || forms.at(-1)?.id !== pending.interruptId || forms.at(-1)?.size !== 1
          || outcomes.at(-1) !== 'waiting') {
          failures.add('live-reissue-hidden');
          break;
        }
        visible++;
        form = pending;
      }
      details.liveReissues = visible;
      if (visible === 2) await (await submit(form)).completion;
    }
    const final = await read();
    const receipts = readCapabilityExecutions(final.messages).filter(r => r.result.delivery);
    const attempts = events(dir).filter(e => e.kind === 'attempt').map(e => e.desk);
    const expected = solo ? 'east' : 'east,north';
    check(outcomes.at(-1) === 'completed' && !final.pendingInterrupt && !(await snapshot()).pendingInterrupt, 'unfinished');
    check(attempts.slice().sort().join() === expected && writes().map(w => w.desk).sort().join() === expected, 'execution-count');
    check(writes().every(w => w.code && receipts.filter(r => r.execution.capability === w.desk
      && r.result.delivery!.text.includes(w.code!)).length === 1), 'lost-delivery');
    writeFileSync(join(dir, 'live.json'), JSON.stringify({
      scenario, ...details, forms: forms.map(f => f.size), outcomes, admitted, attempts,
      writes: writes().map(w => w.desk), failures: [...failures],
    }));
  } finally {
    context.release();
    tool.release();
    host.close();
  }
}
