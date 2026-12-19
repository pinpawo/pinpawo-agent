import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { planFirstInput, planFirstScenarios, planFirstVariant, scorePlanFirst } from './supervisor-plan-first';

test('fixture reproduces main history: plan_request then delegate per earlier run, no private plan submission', () => {
  for (const scenario of planFirstScenarios(3)) {
    const input = planFirstInput(scenario, `fixture-${scenario.name}`);
    const calls = input.messages.flatMap((m) => AIMessage.isInstance(m) ? m.tool_calls ?? [] : []).map((c) => c.name);
    const runs = scenario.prior.length;
    assert.equal(calls.filter((name) => name === 'plan_request').length, runs + 1);
    assert.equal(calls.filter((name) => name === 'delegate_capability').length, runs);
    assert.equal(calls.includes('update_plan'), false);
    assert.deepEqual(calls.slice(0, 2), ['plan_request', 'delegate_capability']);
    assert.equal(calls.at(-1), 'plan_request');
    assert.equal(input.mode, 'entry');
    assert.deepEqual(input.state, { runId: null, goal: null, plan: [] });
  }
});

test('each explicit Plan scenario retains its relevant prior run', () => {
  assert.equal(planFirstScenarios(0).length, 3);
  for (const scenario of planFirstScenarios(0)) assert.equal(scenario.prior.length, 1, scenario.name);
  assert.equal(planFirstScenarios(16).find(s => s.name === 'batch-follow-up')!.prior.length, 17);
});

test('the requested checklist must contain distinct tasks without prescribing tool order', () => {
  const [scenario, three] = planFirstScenarios(0);
  const plan = { goal: scenario.goal, runId: 'trial', idPrefix: 'q', plan: ['Inspect C', 'Inspect D'].map((objective, i) =>
    ({ id: `q-${i + 1}`, capability: 'general', objective, status: 'pending' as const })) };
  assert.equal(scorePlanFirst(scenario, plan), true);
  assert.equal(scorePlanFirst(three, plan), false);
  assert.equal(scorePlanFirst(scenario, undefined), false);
  assert.equal(scorePlanFirst(scenario, { ...plan, plan: plan.plan.map(item => ({
    ...item, objective: item.objective.replace('D', 'B'),
  })) }), false, 'Revisiting B cannot substitute for requested module D.');
  assert.equal(scorePlanFirst(scenario, { ...plan, plan: [plan.plan[0], plan.plan[0]] }), false);
});

test('the diagnostic defaults to current guidance and rejects retired variants', () => {
  assert.equal(planFirstVariant(), 'current');
  assert.equal(planFirstVariant('current'), 'current');
  for (const retired of ['previous', 'systemOnly', 'current,previous']) {
    assert.throws(() => planFirstVariant(retired), /PLAN_FIRST_VARIANTS=current/);
  }
});
