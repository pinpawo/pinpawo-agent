import { evaluateSupervisorWorkMode, workModeCases } from './supervisor-work-mode';
import { evaluateSupervisorClarification, observeBoundaryToolAttempts, supervisorBoundaryRegistry, supervisorClarificationCases } from './supervisor-boundary-clarification';
import { createDestinationQuestionJudge } from './supervisor-boundary-destination-judge';
import { createPublicationJudge } from './supervisor-boundary-publication-judge';
import { createAcceptAndFinishJudge } from './supervisor-boundary-finish-judge';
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
let evaluationErrors = 0;
const catalog = createCapabilityCatalog({ registry: supervisorBoundaryRegistry });
const disclosure = { ...createCapabilityDisclosureState({ catalog }), disclosedCapabilityNames: ['general'] };
const supervisor = createSupervisorEvalProbe({ model: subject.model, registry: supervisorBoundaryRegistry });
const selected = new Set(process.env.EVAL_CASES?.split(',').filter(Boolean) ?? []);
const clarificationNames = Object.keys(supervisorClarificationCases) as Array<keyof typeof supervisorClarificationCases>;
const probeNames = Object.keys(supervisorBoundaryProbeCases) as Array<keyof typeof supervisorBoundaryProbeCases>;
const caseNames = [...probeNames, ...Object.keys(workModeCases), ...clarificationNames];
assert.ok([...selected].every(name => caseNames.includes(name)), 'Unknown EVAL_CASES entry.');
const seededPublicationDiagnostic = 'read-then-continue-original-publication';
const clarificationSelection = clarificationNames.filter(name => selected.size
  ? selected.has(name)
  : name !== seededPublicationDiagnostic);
const noResult = gradeSupervisorEval({ outcome: false, missing: ['No result was available to score.'] });
const judgeProfileId = process.env.PROMPT_EVAL_JUDGE_PROFILE_ID?.trim();
const needsJudge = clarificationSelection.length !== 0 || !selected.size || selected.has('accept-and-finish');
if (needsJudge && !judgeProfileId) {
  throw new Error('Set PROMPT_EVAL_JUDGE_PROFILE_ID to run the release clarification cases or accept-and-finish.');
}
const judgeModel = needsJudge && judgeProfileId
  ? createDecisionEvalModel({ profileId: judgeProfileId, role: 'judge' })
  : undefined;
if (judgeModel?.metadata.fingerprint === subject.metadata.fingerprint) {
  throw new Error('Boundary subject and judge must have different resolved profile fingerprints.');
}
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
if (judgeModel && clarificationSelection.length) {
  const judge = createDestinationQuestionJudge(judgeModel);
  const judgePublication = createPublicationJudge(judgeModel);
  for (const name of clarificationSelection) {
    try {
      const report = await evaluateSupervisorClarification({ supervisor: subject.model, entry: subject.model, preparationWorker: subject.model }, name, judge, judgePublication);
      if (report.evaluationError) evaluationErrors++;
      else if (!report.passed) failures++;
      console.log(JSON.stringify({ case: name, ...report }));
    } catch (error) {
      failures++;
      console.log(JSON.stringify({ case: name, ...noResult, error: error instanceof Error ? error.name : 'UnknownError' }));
    }
  }
}
const finishJudge = judgeModel && createAcceptAndFinishJudge(judgeModel);
for (const name of probeNames) {
  if (selected.size && !selected.has(name)) continue;
  const input = { ...supervisorFixture({ catalog, runId: name, ...supervisorBoundaryProbeCases[name] }), capabilityDisclosure: disclosure };
  const { attempts, callback } = observeBoundaryToolAttempts();
  try {
    const actual = await supervisor.invoke(input, { callbacks: [callback] });
    const report = await scoreBoundaryProbe(name, input, actual, attempts, finishJudge);
    if (report.evaluationError) evaluationErrors++;
    else if (!report.passed) failures++;
    let decision;
    try { decision = readSupervisorDecision(actual); } catch { /* A probe can end without a usable decision. */ }
    console.log(JSON.stringify({ case: name, ...report, decision, attempts }));
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ case: name, ...noResult,
      error: error instanceof Error ? error.name : 'UnknownError', attempts }));
  }
}
process.exitCode = failures || evaluationErrors ? 1 : 0;
