import { evaluateSupervisorWorkMode, workModeCases } from './supervisor-work-mode';
import { evaluateSupervisorClarification, observeBoundaryToolAttempts, supervisorBoundaryRegistry, supervisorClarificationCases } from './supervisor-boundary-clarification';
import { scoreBoundaryProbe, supervisorBoundaryProbeCases } from './supervisor-boundary-probe';
import { gradeSupervisorEval } from './supervisor-eval-grade';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog.ts';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure.ts';
import { supervisorFixture, readSupervisorDecision } from './supervisor-fixtures';
import { createDecisionEvalModel } from './scripts/decision-eval-model.ts';

const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID
  ?? (JSON.parse(readFileSync(configPath, 'utf8')) as { models: { defaultProfileId: string } }).models.defaultProfileId;
const subject = createDecisionEvalModel({ profileId, role: 'subject' });
let failures = 0;
const catalog = createCapabilityCatalog({ registry: supervisorBoundaryRegistry });
const disclosure = { ...createCapabilityDisclosureState({ catalog }), disclosedCapabilityNames: ['general'] };
const supervisor = createSupervisorEvalProbe({ model: subject.model, registry: supervisorBoundaryRegistry });
const selected = new Set(process.env.EVAL_CASES?.split(',').filter(Boolean) ?? []);
const clarificationNames = Object.keys(supervisorClarificationCases) as Array<keyof typeof supervisorClarificationCases>;
const probeNames = Object.keys(supervisorBoundaryProbeCases) as Array<keyof typeof supervisorBoundaryProbeCases>;
const caseNames = [...probeNames, ...Object.keys(workModeCases), ...clarificationNames];
assert.ok([...selected].every(name => caseNames.includes(name)), 'Unknown EVAL_CASES entry.');
const noResult = gradeSupervisorEval({ outcome: false, missing: ['No result was available to score.'] });
for (const [name, work] of Object.entries(workModeCases)) {
  if (selected.size && !selected.has(name)) continue;
  try {
    const report = await evaluateSupervisorWorkMode(subject.model, work);
    if (!report.passed) failures++;
    console.log(JSON.stringify({ case: name, ...report }));
  } catch (error) {
    failures++;
    console.log(JSON.stringify({ case: name, ...noResult, error: error instanceof Error ? error.name : 'UnknownError' }));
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
    console.log(JSON.stringify({ case: name, ...noResult, error: error instanceof Error ? error.name : 'UnknownError' }));
  }
}
for (const name of probeNames) {
  if (selected.size && !selected.has(name)) continue;
  const input = { ...supervisorFixture({ catalog, runId: name, ...supervisorBoundaryProbeCases[name] }), capabilityDisclosure: disclosure };
  const { attempts, callback } = observeBoundaryToolAttempts();
  try {
    const actual = await supervisor.invoke(input, { callbacks: [callback] });
    const report = scoreBoundaryProbe(name, input, actual, attempts);
    if (!report.passed) failures++;
    let decision;
    try { decision = readSupervisorDecision(actual); } catch { /* A probe can end without a usable decision. */ }
    console.log(JSON.stringify({ case: name, ...report, decision, attempts }));
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ case: name, ...noResult,
      error: error instanceof Error ? error.name : 'UnknownError', attempts }));
  }
}
process.exitCode = failures ? 1 : 0;
