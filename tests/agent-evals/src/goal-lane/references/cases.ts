import assert from 'node:assert/strict';
import { scenarios } from '../lifecycle/cases';

export type Resource = {
  turn: number;
  kind: 'needed' | 'retired' | 'other';
  ref: string;
  title: string;
  body: string;
  note: string;
  fact: string;
};

// Only the original reply mentions a locator. Neither the goal lane nor
// the final handoff is allowed to carry one of the answers.
export function makeCase(scenario: string, resources: Resource[], request: string, checks: [string, string]) {
  const spec = structuredClone(scenarios[scenario]);
  assert.equal(new Set(resources.map(r => r.turn)).size, resources.length);
  assert.equal(new Set(resources.map(r => r.ref)).size, resources.length);
  assert.equal(resources.filter(r => r.kind === 'needed').length, 2);
  for (const item of resources) {
    assert.ok(item.turn <= spec.history.length - 5 && item.note.includes(item.ref));
    spec.history[item.turn - 1][2] += ' ' + item.note;
  }
  if (spec.request === '继续') spec.history.at(-1)![0] += request;
  else spec.request += request;
  spec.task += request;
  spec.criteria.background = checks;
  const { history, task } = spec;
  const publicText = JSON.stringify([history, task, spec.request, resources.map(r => [r.title, r.ref])]);
  for (const { ref, body, fact } of resources) {
    assert.ok(fact && body.includes(fact) && !publicText.includes(fact), ref);
    assert.ok(resources.every(r => r.ref === ref || !r.body.includes(fact)));
    assert.equal(JSON.stringify(history).split(ref).length, 2);
  }
  return { spec, resources };
}
