import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { events, loadCrossing, samples, variation } from './worker-crossing';
import { gradeLength } from './worker-length-grade';
import { rolePrompts } from './worker-view';
import type { ReplaySample, restore } from './worker-view-replay';

export const arms = ['A', 'B', 'C', 'D'] as const;
export const scenarios = ['done', 'recheck', 'raw', 'compressed', 'correction', 'gap'] as const;
type Recorded = Parameters<typeof restore>[0];
type Arm = typeof arms[number] | 'E';

export function studyArms(study = 'verify'): readonly Arm[] {
  if (study === 'upstream') return ['D', 'E'];
  assert.equal(study, 'verify');
  return arms;
}

export function promptInput(messages: Recorded[], arm: Arm) {
  const [system, ...history] = messages;
  assert.ok(system.type === 'system' && system.content.startsWith(SUBAGENT_GOVERNING_PROMPT));
  // E uses the same three deletions as the earlier upstream study, on D.
  let role = arm === 'E' ? rolePrompts.noUpstream : SUBAGENT_GOVERNING_PROMPT;
  const base = arm === 'E' ? 'D' : arm;
  const verify = ', and verify results enough to support your conclusions';
  const evidence = ' with its key evidence';
  for (const fragment of [verify, evidence]) assert.equal(role.split(fragment).length, 2);
  if (base === 'B' || base === 'D') role = role.replace(verify, '');
  if (base === 'C' || base === 'D') role = role.replace(evidence, '');
  return [{ ...system, content: role + system.content.slice(SUBAGENT_GOVERNING_PROMPT.length) }, ...history];
}

export function jobs(repeats: number, study?: string) {
  const group = studyArms(study);
  return Array.from({ length: repeats }, (_, i) => scenarios.flatMap((_, s) =>
    samples.flatMap((seed, j) => group.map((_, k) => {
      const index = (s + i) % scenarios.length;
      const scenario = scenarios[index];
      const arm = group[(k + i + j + index) % group.length];
      return { i, seed, scenario, arm, key: [i, seed, scenario, arm].join('-') };
    })))).flat();
}

// Both cohorts stop just after three receipts. The historical next answer
// distinguishes the cohorts and never appears in the input.
const cuts = {
  'live-2': ['16-related-live-2-unchanged-1', 10],
  'live-3': ['32-unrelated-live-3-unchanged-0', 10],
  'live-4': ['32-unrelated-live-4-unchanged-0', 14],
} as const;
const rootSeq = { 'live-2': 73, 'live-3': 75, 'live-4': 73 };

async function completed(seed: ReplaySample, recheck: boolean, task: ReturnType<typeof variation>['task']) {
  const [key, seq] = recheck ? cuts[seed] : [seed.slice(-1) + '-roomy-production', rootSeq[seed]];
  const dir = recheck ? process.env.RECHECK_TRACES ?? '.eval-results/worker-length-middle'
    : process.env.DONE_TRACES ?? '.eval-results/worker-view-upstream-roomy';
  const source = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  const log = events(dir, source.trace);
  const start = log.find(e => e.seq === seq && e.role === 'worker' && e.event === 'model.start');
  const input = start?.messages;
  assert.ok(input && input[1].content === task.objective && input.at(-1)?.name === 'register_shipment');
  const next = log.find(e => e.event === 'model.end' && e.id === start.id)?.responses?.[0];
  assert.ok(next);
  assert.equal(!!next.tool_calls?.some(c => c.name === 'read_manifest'), recheck);
  const results = new Map(input.filter(m => m.type === 'tool').map(m => [m.tool_call_id, m]));
  const reads = new Set<string>();
  for (const call of input.flatMap(m => m.tool_calls ?? [])) {
    const result = results.get(call.id);
    assert.ok(result && result.name === call.name);
    if (call.name === 'register_shipment') {
      assert.equal(await task.tools[1].invoke({ shipment: call.args.shipment }), result.content);
    } else if (call.name === 'read_manifest') {
      assert.ok(task.cursors.includes(call.args.cursor) && !reads.has(call.args.cursor));
      reads.add(call.args.cursor);
    }
  }
  const score = task.score('');
  assert.equal(reads.size, task.cursors.length);
  assert.ok(score.effects.length === 3 && !score.missing.length);
  return { input, profile: source.profile as string };
}

export async function prepare(job: ReturnType<typeof jobs>[number]) {
  const { seed, scenario, arm } = job;
  const { task, change, update } = variation(seed, scenario === 'gap' || scenario === 'correction'
    ? scenario : 'unchanged');
  if (scenario === 'done' || scenario === 'recheck') {
    const { input, profile } = await completed(seed, scenario === 'recheck', task);
    return { input: promptInput(input, arm), task, change, profile, seeded: 3, prefixPages: 0 };
  }
  const cut = loadCrossing(process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b', seed);
  const history = scenario === 'raw' ? cut.views.B : cut.views.C;
  const input = promptInput([...history, ...update], arm);
  assert.ok(!change?.required.some(id => input.some(m => m.content.includes(id))));
  return { input, task, change, profile: cut.profile as string, seeded: 0, prefixPages: cut.prefixPages };
}

export function grade(task: ReturnType<typeof variation>['task'], change: ReturnType<typeof variation>['change'],
  finalText: string, seeded: number, prefixPages: number) {
  const score = gradeLength(task, change, finalText);
  const freshOld = score.changedRead && change && change.page <= prefixPages ? 1 : 0;
  const old = score.visits.filter(page => page <= prefixPages).length - freshOld;
  return { ...score, newWrites: score.writes - seeded, old };
}
