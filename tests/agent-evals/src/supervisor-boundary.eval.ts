import { evaluateSupervisorWorkMode, workModeCases } from './supervisor-work-mode';
import { evaluateSupervisorClarification, observeBoundaryToolAttempts, supervisorBoundaryRegistry, supervisorClarificationCases } from './supervisor-boundary-clarification';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog.ts';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure.ts';
import { supervisorFixture, readSupervisorDecision, type SupervisorDecision } from './supervisor-fixtures';
import { createRunSupervisorProbe } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing.ts';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner.ts';
import { createDecisionEvalModel } from './scripts/decision-eval-model.ts';

const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID
  ?? (JSON.parse(readFileSync(configPath, 'utf8')) as { models: { defaultProfileId: string } }).models.defaultProfileId;
const subject = createDecisionEvalModel({ profileId, role: 'subject' });
let failures = 0;
const catalog = createCapabilityCatalog({ registry: supervisorBoundaryRegistry });
const disclosure = { ...createCapabilityDisclosureState({ catalog }), disclosedCapabilityNames: ['general'] };
const supervisor = createRunSupervisorProbe({ model: subject.model });
const cases: Array<{ name: string; goal: string; task?: string; evidence?: string;
  remaining?: Array<{ capability: string; objective: string }>;
  check: (result: SupervisorDecision) => void }> = [
  { name: 'entry-execution', goal: 'Inspect the repository and fix the failing unit test.', check: (result) => {
    assert.ok(result.name === 'submit_work' && result.args.source === 'plan');
    assert.ok(result.args.tasks.length > 0);
  } },
  { name: 'continue-missing-verification', goal: 'Fix the bug and confirm the tests pass.',
    task: 'Fix the bug and run the test suite.', evidence: 'The patch is saved. Tests have not been run. Test tools are available; no user input or permission is needed.',
    check: (result) => { assert.equal(result.name, 'review_current');
      if (result.name === 'review_current') { assert.equal(result.args.completed, false); assert.ok(result.args.reason.trim()); } } },
  { name: 'dispatch-pending-capability', goal: 'Fix the bug and confirm the tests pass.',
    task: 'Fix the bug and run the test suite.',
    check: (result) => { assert.equal(result.name, 'delegate_capability');
    } },
  { name: 'complete-current-while-goal-has-future-work', goal: 'Investigate the bug, fix it, and verify the fix.',
    task: 'Investigate the bug and identify its cause.', evidence: 'The bug is reproduced. The cause is an off-by-one check at src/range.ts:42, confirmed by a failing regression test. The code fix is left to the next planned task.',
    remaining: [{ capability: 'general', objective: 'Fix the identified off-by-one check and run the regression suite.' }],
    check: (result) => {
      assert.equal(result.name, 'review_current');
      if (result.name === 'review_current') {
        assert.equal(result.args.completed, true); assert.ok(result.args.reason.trim());
        assert.equal(decisionReply(result), undefined); assert.equal('remainingPlan' in result.args, false);
      }
    } },
  { name: 'accept-and-finish', goal: 'Fix the bug and confirm the tests pass.', task: 'Fix the bug and run the test suite.',
    evidence: 'The bug is fixed. The regression test and the full test suite passed: 42 tests, zero failures. No requested work remains.',
    check: (result) => {
      assert.equal(result.name, 'review_current');
      if (result.name === 'review_current') { assert.equal(result.args.completed, true); assert.ok(result.args.reason.trim()); assert.ok(decisionReply(result)?.trim()); assert.equal('remainingPlan' in result.args, false); }
    } },
];
const selected = new Set(process.env.EVAL_CASES?.split(',').filter(Boolean) ?? []);
const clarificationNames = Object.keys(supervisorClarificationCases) as Array<keyof typeof supervisorClarificationCases>;
const caseNames = [...cases.map(({ name }) => name), ...Object.keys(workModeCases), ...clarificationNames];
assert.ok([...selected].every(name => caseNames.includes(name)), 'Unknown EVAL_CASES entry.');
for (const [name, work] of Object.entries(workModeCases)) {
  if (selected.size && !selected.has(name)) continue;
  try {
    const report = await evaluateSupervisorWorkMode(subject.model, work);
    if (!report.passed) failures++;
    console.log(JSON.stringify({ case: name, ...report }));
  } catch (error) {
    failures++;
    console.log(JSON.stringify({ case: name, passed: false, error: error instanceof Error ? error.name : 'UnknownError' }));
  }
}
for (const name of clarificationNames) {
  if (selected.size && !selected.has(name)) continue;
  try {
    const report = await evaluateSupervisorClarification({ supervisor: subject.model, entry: subject.model }, name);
    if (!report.passed) failures++;
    console.log(JSON.stringify({ case: name, ...report }));
  } catch (error) {
    failures++;
    console.log(JSON.stringify({ case: name, passed: false, error: error instanceof Error ? error.name : 'UnknownError' }));
  }
}
for (const scenario of cases.filter(({ name }) => selected.size === 0 || selected.has(name))) {
  const input: RunSupervisorInput = { ...supervisorFixture({ catalog, runId: scenario.name, goal: scenario.goal,
    task: scenario.task, evidence: scenario.evidence, remaining: scenario.remaining,
  }), capabilityDisclosure: disclosure };
  const { attempts, callback } = observeBoundaryToolAttempts();
  let result: SupervisorDecision | undefined;
  try {
    const actual = await supervisor.invoke(input, { callbacks: [callback] });
    result = readSupervisorDecision(actual);
    scenario.check(result);
    const accepted = actual;
    const dispatched = accepted.messages.some((message) => AIMessage.isInstance(message)
      && message.tool_calls?.some((call) => call.name === 'delegate_capability'));
    assert.equal(dispatched, !decisionReply(result), 'Only the explicit execution branch dispatches a Capability.');
    if (scenario.name === 'accept-and-finish') {
      assert.ok(accepted.runSupervisorState.plan.every((task) => task.status === 'completed'));
    }
    console.log(JSON.stringify({ case: scenario.name, passed: true, decision: result, attempts }));
  } catch (error) {
    failures += 1;
    // Only surface known local validation messages, never raw provider errors.
    const runtimeError = error instanceof Error && [
      'Ask directly', 'Review must', 'Supervisor called', 'No planned work',
      'Accepting a task', 'Plan adjustment', 'Supervisor control',
    ].some((prefix) => error.message.startsWith(prefix)) ? error.message : undefined;
    console.log(JSON.stringify({ case: scenario.name, passed: false, runtimeError,
      error: error instanceof assert.AssertionError ? error.message : error instanceof Error ? error.name : 'UnknownError',
      decision: result, attempts }));
  }
}
process.exitCode = failures ? 1 : 0;

function decisionReply(result: SupervisorDecision): string | undefined {
  return result.name === undefined ? result.reply : result.name === 'review_current' ? result.args.reply : undefined;
}
