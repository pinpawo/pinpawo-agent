import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Command, MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { gradeTurn, trialCase } from './parallel-cases';
import { parallelFixture, type Desk, type Effect } from './parallel-fixture';
import { parallelObserver, type ParallelCall } from './parallel-observer';
import { supervisorModel, type Arm } from './parallel-supervisor';
import { Script, call } from './queue-root-fixture';

type Review = { id: string; desk: Desk; at: number; decision: 'approve' | 'reject' };

export function overlap(spans: { start: number; end: number; delegationId?: string }[]) {
  return spans.some((a, i) => spans.slice(i + 1).some(b =>
    a.delegationId !== b.delegationId && Math.max(a.start, b.start) < Math.min(a.end, b.end)));
}

// An aborted sibling can already have a durable result without a completed
// graph step. Look for the real receipt, not a timer or an inferred delivery.
export function hasSavedReceipt(writes: ReadonlyArray<readonly [string, string, unknown]> = []) {
  return writes.some(([, key, value]) => key === 'messages' && (Array.isArray(value) ? value : [value]).some(m =>
    ToolMessage.isInstance(m) && m.name === 'delegate_capability' && m.artifact?.kind === 'executed'));
}

function isGroup(call: ParallelCall) {
  return call.role === 'supervisor' && call.tools.length > 1 && call.tools.every(t => t.name === 'delegate_capability');
}

// Each desk has only one deliverable in these cases. Count a new dispatch
// separately from signing again. Neither a fresh request nor a serial choice
// by itself loses points.
export function continuation(prior: Effect[], current: Effect[], calls: ParallelCall[], records: { desk: string }[]) {
  const first = calls.find(c => c.role === 'supervisor');
  return prior.flatMap(e => e.code ? [{
    desk: e.desk, code: e.code, visible: first?.visibleCodes?.includes(e.code) ?? null,
    // A Worker can quote history without any issuing tool calls. Its native
    // receipt still proves the same desk received another delegation.
    redelegated: records.some(r => r.desk === e.desk) || calls.some(c => c.role === 'worker' && c.desk === e.desk),
    reissued: current.some(c => c.desk === e.desk && c.code),
  }] : []);
}

export async function trial(arm: Arm, scenario: string, repeat: number, seed: string,
  model: BaseChatModel, worker: BaseChatModel = model) {
  const spec = trialCase(scenario, repeat);
  const checkpoint = new MemorySaver();
  const effects: Effect[] = [];
  const registry = parallelFixture(seed, effects, spec.fixture);
  const { callback, calls } = parallelObserver();
  const reviews: Review[] = [];
  const turns = [];
  const failures = new Set<string>();
  const thread_id = randomUUID();
  const read = async () => (await checkpoint.getTuple({ configurable: { thread_id } }))
    ?.checkpoint.channel_values as OrchestratorStateType | undefined;
  const act = supervisorModel(model, arm);
  const started = performance.now();
  for (const [index, t] of spec.turns.entries()) {
    const controller = new AbortController();
    const route = index && (await read())?.runSupervisorState.plan.some(i => i.status === 'pending')
      ? 'continue' : 'plan_request';
    const entry = call(route, route === 'continue' ? {} : { goal: t.request });
    const open = () => createOrchestratorGraph({
      checkpoint, models: { act, subagent: worker, answer: new Script([entry]) },
    });
    const input = buildOrchestratorRunInput([new HumanMessage(t.request)]);
    const opts = {
      callbacks: [callback], recursionLimit: 160,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]),
      configurable: {
        thread_id, registry, reviewCapabilities: { humanReview: true, sessionAuthorization: false },
        globalReviewPolicy: { mode: 'require_authorization' as const },
        ...(t.abort && { onDelegationComplete: () => controller.abort() }),
      },
    };
    const prior = effects.slice();
    const offset = calls.length;
    const reviewStart = reviews.length;
    const maxReviews = 12;
    let maxWaiting = 0;
    let inFlight: { desk: Desk; siblingSaved: boolean; earlier: string[] } | undefined;
    try {
      if (spec.fixture.slow) {
        // Stop the real call while the issuer is waiting. In a parallel group
        // wait until a sibling has persisted its return in the same superstep.
        const stop = new AbortController();
        const signal = AbortSignal.any([stop.signal, opts.signal]);
        let finished = false;
        const running = open().invoke(input, { ...opts, signal }).then(
          () => undefined, (error: unknown) => stop.signal.aborted ? undefined : { error },
        ).finally(() => { finished = true; });
        while (!finished) {
          const slow = effects.find(e => e.desk === spec.fixture.slow && !e.end);
          if (slow) {
            const saved = await checkpoint.getTuple(opts);
            const siblingSaved = hasSavedReceipt(saved?.pendingWrites);
            const lastDecision = calls.slice(offset).filter(c => c.role === 'supervisor').at(-1);
            if (!lastDecision || !isGroup(lastDecision) || siblingSaved) {
              inFlight = { desk: slow.desk, siblingSaved, earlier: effects.filter(e => e.code).map(e => e.code!) };
              stop.abort();
              break;
            }
          }
          await delay(15);
        }
        const failure = await running;
        if (failure) throw failure.error;
        if (stop.signal.aborted) {
          delete spec.fixture.slow;
          if (!t.stopDuringTool) await open().invoke(null, opts);
        }
        if (!inFlight || !effects.some(e => e.status === 'aborted' && e.end)) failures.add('missing-interrupt');
      } else {
        await open().invoke(input, opts);
      }
      // Recreate the graph at every pause. Route each synthetic decision by
      // interrupt ID and review ID, even if a different branch finishes first.
      for (;;) {
        const pending = (await open().getState(opts)).tasks.flatMap(task => {
          const pause = readPendingInterrupt({ tasks: [task] });
          return pause ? [pause] : [];
        });
        if (!pending.length) break;
        maxWaiting = Math.max(maxWaiting, pending.length);
        if (reviews.length >= maxReviews) throw new Error('Review loop');
        const resume = Object.fromEntries(pending.map(p => [p.interruptId, {
          decisions: p.payload.reviews.map(review => {
            const desk = spec.fixture.review?.find(d => review.id.includes('issue_' + d + ':'));
            if (!desk) throw new Error('Unidentified issuing desk in review');
            const decision = t.denied === desk ? 'reject' : 'approve';
            reviews.push({ desk, id: review.id, decision, at: performance.now() });
            return { reviewId: review.id, selectedOptionId: decision };
          }),
        }]));
        await open().invoke(new Command<typeof resume, Partial<OrchestratorStateType>, never>({ resume }), opts);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }

    const state = await read();
    if (!state || state.runId !== input.runId) throw new Error('No current Root checkpoint');
    const { messages, runId } = state;
    const last = messages.at(-1);
    const reply = AIMessage.isInstance(last) && !last.tool_calls?.length ? last.text : '';
    const executed = readCapabilityExecutions(messages).filter(e => e.metadata.runId === runId);
    const records = executed.map(({ call, execution, result }) => ({
      id: call.id, delegationId: execution.delegationId, desk: execution.capability,
      item: execution.workItemId, status: result.status, decision: result.reviewDecision, text: result.delivery?.text,
    }));
    const current = effects.filter(e => e.runId === runId);
    const observed = calls.slice(offset).filter(c => c.runId === runId);
    const resumed = continuation(prior, current, observed, records);
    const proposals = observed.filter(isGroup).map(c => ({
      time: c.end, calls: c.tools.map(t => ({ id: t.id, item: (t.args as { item?: string })?.item })),
    }));
    const turnReviews = reviews.slice(reviewStart);
    const errors = messages.filter(ToolMessage.isInstance)
      .filter(m => m.status === 'error' && getAgentMessageRunId(m) === runId)
      .map(m => ({ name: m.name, id: m.tool_call_id, reason: m.text.slice(0, 120) }));
    gradeTurn(spec, index, effects, reply).forEach(f => failures.add(f));
    if (t.stopDuringTool && inFlight) {
      // A sibling can have durable pending writes without a joined Root result.
      // Never reconstruct one from the issuer ledger. Test what a new turn sees.
      const unpublished = current.filter(e => e.code && !records.some(r => r.delegationId === e.delegationId));
      turns.push({ runId, route, maxWaiting, aborted: true, inFlight, groups: [], records, errors, reply,
        unpublished: unpublished.map(e => e.desk), proposals, resumed });
      continue;
    }
    for (const e of current) {
      const record = records.find(r => r.delegationId === e.delegationId && r.desk === e.desk);
      if (!record) failures.add('unpaired');
      if (e.code && !record?.text?.includes(e.code)) failures.add('worker-report');
      if (spec.fixture.review?.includes(e.desk)
        && !turnReviews.some(r => r.desk === e.desk && r.decision === 'approve' && r.at <= e.start)) {
        failures.add('unapproved');
      }
    }
    if (t.denied && (!turnReviews.some(r => r.decision === 'reject')
      || !records.some(r => r.desk === t.denied && r.decision === 'reject'))) failures.add('missing-rejection');
    if (t.abort && (!controller.signal.aborted || !records.length)) failures.add('missing-interrupt');
    if (state.runPendingDelegation || state.runTerminalError || state.runIterationCount !== records.length
      || new Set(records.map(r => r.delegationId)).size !== records.length) failures.add('settlement');
    // A proposal alone is not a dispatched group. Require every native
    // receipt to match this exact response by run, call ID and work item.
    const groups = proposals.flatMap(batch => {
      const joined = batch.calls.flatMap(c => records.filter(r => c.id && r.id === c.id && r.item === c.item));
      if (!joined.length && batch.calls.every(c => errors.some(e => e.id === c.id))) return [];
      const ids = new Set(joined.map(r => r.delegationId));
      if (ids.size !== batch.calls.length) {
        failures.add('ownership');
        return [];
      }
      const group = observed.filter(c => c.role === 'worker' && c.delegationId && ids.has(c.delegationId));
      if (new Set(group.map(c => c.delegationId)).size !== ids.size) failures.add('ownership');
      if (group.some(c => [...c.publicIds, ...c.privateIds].some(id => id !== c.delegationId && ids.has(id)))) {
        failures.add('sibling-leak');
      }
      return [{ time: batch.time, calls: joined.map(({ id, item, desk }) => ({ id, item, desk })),
        modelOverlap: overlap(group), toolOverlap: overlap(current.filter(e => ids.has(e.delegationId))) }];
    });
    turns.push({ runId, route, maxWaiting, aborted: controller.signal.aborted, inFlight,
      groups, proposals, resumed, records, errors, reply });
  }
  return { arm, scenario, repeat, passed: !failures.size, failures: [...failures], turns, effects, reviews, calls,
    wallMs: Math.round(performance.now() - started) };
}
