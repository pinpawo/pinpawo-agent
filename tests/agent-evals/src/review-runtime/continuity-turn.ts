import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { END, MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph, readCapabilityExecutions } from '@pinpawo/pet-agent';
import { buildAgentGraphConfigurable, HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import { runAgentSessionTurn, type AgentSessionTurnRequest } from '../../../../services/host/src/agent/chatSessionAdapter';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { continuityFixture, events } from './continuity-fixture';

export type Observation = {
  phase: string; pid: number; status: string; forms: number[]; submissions: number[];
  offered?: string; reviewIds: string[]; pending?: string; remaining: string[]; handoff: boolean; ended: number; active: string[];
  items: { id: string; desk: string }[]; reply?: string; leak: boolean;
  deliveries: { desk: string; item: string; run: string; delegation: string; text: string }[];
  rejected: number; cancelled: number; pendingOnOpen: boolean; tasksOnOpen: boolean;
  nativeIds: string[];
  openIds?: string[]; openAnswers?: number; openInvalid?: boolean; recorded?: number;
};

const memory = new MemorySaver();
const threadId = 'continuity';
function userText(scenario: string) {
  if (scenario.includes('change')) return '取消东仓，改办南仓，保留北仓已签发的编号。';
  if (scenario.includes('replace')) return '取消原东仓申请，给东仓办理一份新的临时凭证，保留北仓编号。';
  return '继续';
}

// The public graph operation commits any already-returned writes without
// running a Worker. A completed sibling can leave an unexecuted join scheduled.
async function closeTurn(setup: AgentChannelSetup) {
  const graph = createOrchestratorGraph(setup.graphConfig);
  const cfg = { configurable: buildAgentGraphConfigurable(setup) };
  await graph.updateState(cfg, null, END);
  const state = await graph.getState(cfg);
  if (state.tasks.length === 1 && state.tasks[0].name === 'joinParallel') {
    await graph.updateState(cfg, null, END);
    return 2;
  }
  return 1;
}

async function turn(arm: string, dir: string, storage: string, scenario: string, phase: string) {
  const answers = process.argv[7] === 'answers';
  const bridge = ['bare', 'carry', 'production'].includes(arm) ? null : await import('./bridge');
  bridge?.startTurn();
  const file = join(dir, 'observations.jsonl');
  const prior: Observation[] = existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
  const review = scenario.includes('review');
  const waitingStop = scenario.includes('wait') && phase === 'start';
  const stop = answers
    ? scenario.startsWith('crash') && phase === (scenario.includes('again') ? 'second' : 'approve')
    : (phase === (review ? 'approve' : 'start')) && !['review-approve', 'review-reject'].includes(scenario);
  const abort = new AbortController();
  let blocked = false;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { registry, models } = continuityFixture({
    dir, phase, scenario, ...(stop && { wait, onStart: () => {
      if (scenario.includes('early')) process.exit(23); // first tool instruction, before any polling/readback
      blocked = true;
    } }),
  });
  const setup: AgentChannelSetup = {
    registry, graphConfig: { models, checkpoint: storage === 'file' ? new FileSaver(join(dir, 'state.json')) : memory },
    input: { threadId, messages: [], signal: abort.signal, globalReviewPolicy: { mode: 'require_authorization' } },
    interfaceContext: { kind: 'tui', threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
  };
  const service = new HostGraphService();
  const read = () => service.readThreadState(setup);
  const inspect = () => createOrchestratorGraph(setup.graphConfig).getState({
    configurable: buildAgentGraphConfigurable(setup),
  });
  const { pendingInterrupt: pending } = await read();
  const opening = phase === 'fresh' ? await inspect() : null;
  const id = randomUUID();
  const forms: number[] = [];
  const submissions: number[] = [];
  let request: AgentSessionTurnRequest;
  if (['approve', 'reapprove', 'second', 'invalid', 'partial', 'effect'].includes(phase)) {
    // A new invocation may request a new decision. Never re-submit an old
    // approval, even on the baseline that leaves the previous form pending.
    if (phase === 'reapprove' && !answers && (!pending || pending.payload.reviews.some(r => prior[0].reviewIds.includes(r.id))
      || !prior.some(r => r.phase === 'fresh' && r.offered === pending.interruptId))) return;
    assert.ok(pending && pending.interruptId === prior.at(-1)?.offered, 'approval changed across restart');
    const decisions = pending.payload.reviews.slice(0, phase === 'partial' ? 1 : undefined).map((r, i) => ({
      reviewId: r.id, selectedOptionId: phase === 'invalid' ? 'unknown' : phase === 'effect' ? 'remember'
        : scenario === 'review-reject' && i === 1 ? 'reject' : 'approve',
    }));
    submissions.push(decisions.length);
    request = { kind: 'resume', requestId: id, resume: { interruptId: pending.interruptId, value: { decisions } } };
  } else {
    request = { kind: 'user_message', requestId: id, message: phase === 'fresh' ? userText(scenario)
      : scenario.includes('solo') ? '办理东仓凭证。' : '北仓和东仓各办理一份凭证。' };
  }

  // Bypass the server preflight for invalid choices and partial batches only.
  // These submissions must leave the graph's questions unanswered.
  const server = answers && !scenario.includes('invalid') && !scenario.includes('partial')
    ? await import('./answer-host') : null;
  const runTurn = (request: AgentSessionTurnRequest) => server
    ? server.serverTurn(dir, setup, service, request, forms, count => {
      appendFileSync(join(dir, 'continuity.jsonl'), JSON.stringify({ phase, kind: 'admitted', count }) + '\n');
      if (scenario.includes('admission')) process.exit(23);
    })
    : runAgentSessionTurn({
      setup, request, graphService: service, isCurrent: () => !abort.signal.aborted,
      emitEvent: e => { if (e.type === 'interrupt.requested') forms.push(e.pendingInterrupt.payload.interactions.length); },
    });
  let finished = false;
  const running = runTurn(request).catch((e: unknown) => {
    if (abort.signal.aborted && e instanceof Error && e.name === 'AbortError') return { status: 'interrupted' } as const;
    throw e;
  }).finally(() => { finished = true; });
  if (stop) {
    const deadline = performance.now() + 15_000;
    try {
      while (!finished) {
        if (blocked && (scenario.includes('solo') || readCapabilityExecutions((await read()).messages)
          .some(r => r.execution.capability === 'north' && r.result.delivery))) {
          if (scenario.startsWith('crash')) {
            await record('exit', 0);
            process.exit(23); // Abrupt exit before abort, stream close or endRun.
          }
          break;
        }
        assert.ok(performance.now() < deadline, 'did not reach requested stop boundary');
        await delay(10);
      }
    } finally {
      if (!finished) abort.abort();
      release();
    }
  }
  const result = await running;
  if (stop) assert.equal(result.status, 'interrupted');
  let ended = 0;
  if (stop || waitingStop) {
    if (waitingStop) assert.equal(result.status, 'waiting');
    if (arm === 'production') {
      if (result.status === 'waiting') {
        // Exercise the client cancellation path, without approving any item.
        const closed = await runTurn({ kind: 'resume', requestId: randomUUID(),
          resume: { interruptId: result.pendingInterrupt.interruptId, value: { action: 'cancel' } } });
        assert.equal(closed.status, 'interrupted');
      }
      await service.endRun(setup);
      ended = 1;
    } else if (arm !== 'batch') ended = await closeTurn(setup);
  }
  await record(result.status, ended, result.status === 'completed' ? result.reply : undefined,
    result.status === 'waiting' ? result.pendingInterrupt : undefined);

  async function record(status: string, ended: number, reply?: string, waiting?: typeof pending) {
    const state = await read();
    const snapshot = await inspect();
    const receipts = readCapabilityExecutions(state.messages);
    const root = JSON.stringify(state.messages);
    const row: Observation = {
      phase, pid: process.pid, status, forms, submissions,
      ...(answers && { recorded: snapshot.values.runReviewAnswers?.length ?? 0 }),
      ...(answers && opening && {
        openIds: opening.tasks.flatMap(t => t.interrupts.map(i => i.id!)),
        openAnswers: opening.values.runReviewAnswers?.length ?? 0,
        openInvalid: opening.tasks.some(t => t.interrupts.some(i =>
          (i.value as { error?: string })?.error === 'invalid_decision')),
      }),
      pendingOnOpen: !!pending, tasksOnOpen: !!(opening?.next.length || opening?.tasks.length),
      offered: waiting?.interruptId,
      reviewIds: waiting?.payload.reviews.map(r => r.id) ?? [],
      nativeIds: waiting?.groups?.map(g => g.interruptId) ?? (waiting ? [waiting.interruptId] : []),
      pending: state.pendingInterrupt?.interruptId, ended,
      remaining: [...new Set([...snapshot.next, ...snapshot.tasks.map(t => t.name)])],
      items: state.currentPlan?.items.map(i => ({ id: i.id, desk: i.capability })) ?? [],
      handoff: !!snapshot.values.runPendingDelegation,
      active: state.currentPlan?.items.filter(i => i.status === 'active').map(i => i.capability) ?? [],
      reply,
      leak: events(dir).some(e => e.kind === 'ticket' && e.ticket && root.includes(e.ticket)),
      deliveries: receipts.flatMap(({ execution, result, metadata }) => result.delivery ? [{
        desk: execution.capability, item: execution.workItemId, run: String(metadata.runId),
        delegation: execution.delegationId, text: result.delivery.text,
      }] : []),
      rejected: receipts.filter(r => r.result.reviewDecision === 'reject').length,
      cancelled: receipts.filter(r => r.result.reviewDecision === 'cancel').length,
    };
    appendFileSync(file, JSON.stringify(row) + '\n');
  }
}

export async function run() {
  const [, , arm, storage, dir, scenario, phases] = process.argv;
  for (const phase of phases.split(',')) await turn(arm, dir, storage, scenario, phase);
}
