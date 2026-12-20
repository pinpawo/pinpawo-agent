import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isGraphDrained, MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions, type PendingInterrupt } from '@pinpawo/pet-agent';
import { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import { runAgentSessionTurn, type AgentSessionTurnRequest } from '../../../../services/host/src/agent/chatSessionAdapter';
import { consumeRootStream, type RootStreamResult } from '../../../../services/host/src/events/rootStreamEventAdapter';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { attempts, effects, fixture, modelCalls } from './fixture';
import { permitResults } from './permit-results';

export type RecordOfTurn = {
  pid: number; phase: string; status: string; before: string[]; after: string[];
  forms: number[]; commands: number[]; submissions: number[]; attempts: string[]; effects: string[]; missing: string[];
  returned: string[]; unreturnedWrites: string[];
  desks: string[]; deliveries: string[]; rejected: string[]; cancelled: string[];
  reentered: number; replyMissing?: string[]; settled?: number;
};

const ids = (p?: PendingInterrupt | null) => p?.payload.reviews.map(r => r.id) ?? [];
const threadId = 'permits';
const start = 'Issue both permits.';
const memory = new MemorySaver();

function requestFor(phase: string, scenario: string, pending: PendingInterrupt | null, submissions: number[]): AgentSessionTurnRequest {
  const requestId = randomUUID();
  if (phase === 'recover') return { kind: 'resume', requestId,
    resume: { interruptId: 'resume-without-input', value: null } };
  if (phase === 'resume' || phase === 'again') {
    assert.ok(pending, 'approval disappeared');
    const idsToAnswer = scenario === 'reject-first' ? ids(pending).slice(0, 1) : ids(pending);
    const decisions = idsToAnswer.map((reviewId, i) => ({
      reviewId, selectedOptionId: scenario === 'reject-first' || (scenario === 'reject' && i === 1) ? 'reject' : 'approve',
    }));
    submissions.push(decisions.length);
    return { kind: 'resume', requestId, resume: { interruptId: pending.interruptId, value: { decisions } } };
  }
  return { kind: 'user_message', requestId, message: phase === 'fresh' ? '继续' : start };
}

async function turn(dir: string, scenario: string, phase: string, storage: string) {
  const bridge = ['production', 'stock'].includes(process.argv[2]) ? null : await import('./bridge');
  bridge?.startTurn();
  const checkpoint = storage === 'file' ? new FileSaver(join(dir, 'store.json')) : memory;
  const abort = new AbortController();
  const service = new HostGraphService();
  let started = false;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { models, registry } = fixture({ dir, scenario, phase, wait, onStart: () => { started = true; } });
  const setup: AgentChannelSetup = {
    registry, graphConfig: { models, checkpoint },
    input: { threadId, messages: [], signal: abort.signal, globalReviewPolicy: { mode: 'require_authorization' } },
    interfaceContext: { kind: 'tui', threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
  };
  const read = () => service.readThreadState(setup);
  const initial = await read();
  const before = ids(initial.pendingInterrupt);
  const forms: number[] = [];
  const submissions: number[] = [];
  const offset = bridge?.commands.length ?? 0;
  async function record(status: string, reply?: string, settled?: number) {
    const state = await read();
    const receipts = readCapabilityExecutions(state.messages);
    const deliveries = receipts.flatMap(r => r.result.delivery
      ? [{ desk: r.execution.capability, text: r.result.delivery.text }] : []);
    const { writes, returned, unreturned, missing, replyMissing } = permitResults(effects(dir), deliveries, reply);
    const row: RecordOfTurn = {
      pid: process.pid, phase, status, before, after: ids(state.pendingInterrupt),
      forms, submissions, commands: bridge?.commands.slice(offset) ?? [],
      desks: initial.pendingInterrupt?.payload.reviews.map(r => r.view.kind === 'plain' ? r.view.body : '') ?? [],
      attempts: attempts(dir), effects: writes.map(e => e.desk),
      returned: returned.map(e => e.desk), unreturnedWrites: unreturned.map(e => e.desk),
      missing: missing.map(e => e.desk), deliveries: deliveries.map(d => d.desk),
      rejected: receipts.filter(r => r.result.reviewDecision === 'reject').map(r => r.execution.capability),
      cancelled: receipts.filter(r => r.result.reviewDecision === 'cancel').map(r => r.execution.capability),
      reentered: modelCalls(dir).filter(c => c.rejected).length,
      replyMissing: reply === undefined ? undefined : replyMissing.map(e => e.desk),
      settled,
    };
    appendFileSync(join(dir, 'turns.jsonl'), JSON.stringify(row) + '\n');
  }
  // A stale approval is a failure, never respond to it just to finish the eval.
  if (phase === 'again') {
    const first: RecordOfTurn = JSON.parse(readFileSync(join(dir, 'turns.jsonl'), 'utf8').split('\n')[0]);
    if (before.length !== 1 || first.after.includes(before[0])) return record('unexpected-reviews');
  }
  if (phase === 'resume' && before.length !== 2) return record('incomplete-batch');
  // Submit the actual form from the previous turn, not a new one fabricated
  // from the reopened snapshot. Compare the identity even across processes.
  const formFile = join(dir, 'last-form.json');
  const submitted = phase === 'resume' || phase === 'again'
    ? JSON.parse(readFileSync(formFile, 'utf8')) as PendingInterrupt : null;
  if (submitted) assert.equal(submitted.interruptId, initial.pendingInterrupt?.interruptId);
  const request = requestFor(phase, scenario, submitted, submissions);
  if (phase === 'recover' && before.length) {
    // Observe what the actual Host presents when the user asks to continue.
    // Do not answer the stale review. Probe null replay separately below.
    const res = await runAgentSessionTurn({
      setup, graphService: service, isCurrent: () => true,
      request: { kind: 'user_message', requestId: randomUUID(), message: '继续' },
      emitEvent: e => { if (e.type === 'interrupt.requested') forms.push(e.pendingInterrupt.payload.interactions.length); },
    });
    assert.equal(res.status, 'waiting');
  }
  if (phase === 'recover' && bridge && request.kind === 'resume') {
    // Historical control only. A Host session accepts only pending approvals;
    // probe null replay at its graph stream boundary without faking a review.
    const stream = await service.stream(setup, request.resume);
    const result: RootStreamResult = { messages: [], interrupts: null, visibleReply: null };
    await consumeRootStream(stream, {
      requestId: request.requestId, isCurrent: () => true, emitEvent: () => {}, onPlan: () => {},
    }, result);
    const state = await read();
    if (state.pendingInterrupt) return record('waiting');
    return record('completed', result.visibleReply?.text ?? result.messages.at(-1)?.text ?? '');
  }
  let finished = false;
  const running = runAgentSessionTurn({
    setup, request, graphService: service, isCurrent: () => !abort.signal.aborted,
    emitEvent: e => { if (e.type === 'interrupt.requested') forms.push(e.pendingInterrupt.payload.interactions.length); },
  }).then(r => r, (e: unknown) => {
    if (isGraphDrained(e)) return { status: 'drained' } as const;
    if (abort.signal.aborted && e instanceof Error && e.name === 'AbortError') return { status: 'interrupted' } as const;
    return { status: 'error', error: e } as const;
  }).finally(() => { finished = true; });

  const boundary = ['stop', 'drain', 'crash', 'fresh', 'fresh-drain', 'unreviewed-lost-ack'].includes(scenario) ? 'start'
    : ['approved-stop', 'approved-drain', 'approved-crash', 'lost-ack'].includes(scenario) ? 'resume' : '';
  if (phase === boundary) {
    // Observe the public Host delivery, never poll FileSaver internals. The East
    // tool is held at the exact same write boundary for stop, exit and drain.
    const deadline = performance.now() + 15000;
    while (!finished) {
      if (started) {
        const receipts = readCapabilityExecutions((await read()).messages);
        if (receipts.some(r => r.execution.capability === 'north' && r.result.delivery)) break;
      }
      assert.ok(performance.now() < deadline, 'did not observe the first durable delivery');
      await delay(10);
    }
    if (!finished) {
      if (scenario.endsWith('crash') || scenario.endsWith('lost-ack')) {
        await record('exit');
        process.exit(23); // No graph cancellation, stream close or graceful shutdown.
      }
      if (scenario.endsWith('drain')) bridge!.control.requestDrain('eval');
      else abort.abort();
      release();
    }
  }
  const result = await running;
  if (result.status === 'error') throw result.error;
  if (result.status === 'waiting') writeFileSync(formFile, JSON.stringify(result.pendingInterrupt));
  const settled = abort.signal.aborted ? ids(await service.settleAbortedRun(setup)).length : undefined;
  await record(result.status, result.status === 'completed' ? result.reply : undefined, settled);
}

export async function run() {
  const [, , , storage, dir, scenario, phases] = process.argv;
  for (const phase of phases.split(',')) await turn(dir, scenario, phase, storage);
}
