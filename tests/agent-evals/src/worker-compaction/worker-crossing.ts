import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AIMessage } from '@langchain/core/messages';
import { fixture } from './fixture';
import { classify } from './worker-single';
import { arms, rolePrompts } from './worker-view';
import { restore, type ReplaySample } from './worker-view-replay';

type Recorded = Parameters<typeof restore>[0];
type Event = {
  seq: number; event: string; role?: string; id: string;
  messages?: Recorded[]; responses?: Recorded[]; usage?: { inputTokens: number; totalTokens: number };
};
export function events(dir: string, trace: string): Event[] {
  return readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

// First handoff, private summary, then the decision just after reading the final page.
// The historical decision is used to check eligibility only.
const cuts = {
  'live-2': [57, 69, 83],
  'live-3': [49, 57, 75],
  'live-4': [53, 61, 79],
} as const;
export const samples = Object.keys(cuts) as ReplaySample[];
export const scenarios = ['unchanged', 'correction', 'gap'] as const;
export type Scenario = typeof scenarios[number];
export { arms };

export function crossingViews(first: Recorded[], delivery: Recorded, second: Recorded[]) {
  const raw = first.slice(4, -2); // exclude synthetic budget call and return
  const suffix = second.slice(7);
  const base = rolePrompts.production;
  const verify = ', and verify results enough to support your conclusions';
  const simplified = rolePrompts.noUpstream;
  assert.ok(second[0].content.startsWith(base) && simplified.split(verify).length === 2);
  const content = simplified.replace(verify, '') + second[0].content.slice(base.length);
  return {
    A: [...first.slice(0, -2), ...suffix],
    // Raw continuation includes both the public delivery and the Worker's private reply.
    B: [...second.slice(0, 5), ...raw, delivery, ...second.slice(6)],
    C: second,
    D: [{ ...second[0], content }, ...second.slice(1)],
  };
}

export function loadCrossing(dir: string, seed: ReplaySample) {
  const source = JSON.parse(readFileSync(join(dir, seed + '.json'), 'utf8'));
  assert.equal(source.result.seed, seed);
  const rows = events(dir, source.trace);
  function at(seq: number, role: string) {
    const start = rows.find(r => r.seq === seq && r.event === 'model.start' && r.role === role);
    assert.ok(start?.messages);
    const response = rows.find(r => r.id === start.id && r.event === 'model.end')?.responses?.[0];
    assert.ok(response);
    return { input: start.messages, response };
  }
  const [handoff, compression, decision] = cuts[seed];
  const { input: first, response: delivery } = at(handoff, 'worker');
  const summary = at(compression, 'summary').response;
  const { input: second, response: historical } = at(decision, 'worker');
  const task = fixture('multi', seed);
  assert.equal(first[1].content, task.objective);
  assert.deepEqual(first.slice(0, 3), second.slice(0, 3));
  assert.equal(first[3].source, 'delegation_briefing');
  assert.equal(first.at(-1)?.name, 'runtime_budget_status');
  assert.equal(second[4].name, 'delegate_capability');
  assert.ok(delivery.content && JSON.parse(second[4].content).delivery.text === delivery.content);
  assert.ok(second[5].source === 'worker_summary' && summary.content && second[5].content.includes(summary.content));
  assert.equal(second[6].source, 'delegation_briefing');
  const prefixPages = (first.length - 6) / 2;
  // Each old shipment, its seal and the source reference must still be visible
  // in the public handoff, the private summary and the new instructions.
  for (const { page, shipment, seal } of task.active.filter(row => row.page < prefixPages)) {
    for (const text of [delivery.content, summary.content, second[6].content]) {
      assert.ok([task.cursors[page], shipment, seal].every(id => text.includes(id)));
    }
  }
  const views = crossingViews(first, delivery, second);
  // Validate every pair in chronological order, including the common suffix.
  const raw = views.A.slice(4);
  assert.equal(raw.length, task.cursors.length * 2);
  task.cursors.forEach((cursor, index) => {
    const calls = raw[index * 2].tool_calls;
    const result = raw[index * 2 + 1];
    assert.ok(calls?.length === 1 && calls[0].name === 'read_manifest' && calls[0].args.cursor === cursor);
    assert.ok(calls[0].id && calls[0].id === result.tool_call_id && result.name === 'read_manifest'
      && result.status === 'success' && result.content.includes(cursor));
  });
  const originalReads = historical.tool_calls?.filter(c => c.name === 'read_manifest')
    .map(c => task.cursors.indexOf(c.args.cursor) + 1) ?? [];
  assert.ok(originalReads.some(p => p > 0 && p <= prefixPages));
  return { views, prefixPages, decision, model: source.model, profile: source.profile, originalReads };
}

export function variation(seed: ReplaySample, scenario: Scenario) {
  const task = fixture('multi', seed);
  const change = scenario === 'unchanged' ? undefined : task.reviseEvidence(scenario);
  const update: Recorded[] = change ? [{ type: 'human', id: seed + '-' + scenario, content: change.request }] : [];
  return { task, change, update };
}

export function measure(answer: AIMessage, cursors: string[], prefixPages: number,
  change?: { page: number; required: string[]; superseded?: string }) {
  const { pages: reads, writes, invalid, decision } = classify(answer, cursors);
  const unchanged = reads.filter(page => page !== change?.page);
  return {
    decision, reads, writes, invalid,
    old: unchanged.filter(page => page <= prefixPages),
    recent: unchanged.filter(page => page > prefixPages),
    target: !!change && reads.includes(change.page),
    fresh: !!change && change.required.every(id => answer.text.includes(id)),
    stale: !!change?.superseded && !!answer.tool_calls?.some(c =>
      c.name === 'register_shipment' && c.args.shipment === change.superseded),
  };
}
