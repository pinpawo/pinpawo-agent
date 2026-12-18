import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetHandoffDataset } from './datasets/budget-handoff.ts';
import { evaluateBudgetHandoffInvariants, runBudgetHandoffCase } from './budget-handoff-evaluation.ts';
import { evaluateModelCallExhaustionInvariants, runModelCallExhaustionCase } from './model-call-exhaustion-evaluation.ts';
import { evaluatePromptGoal } from './prompt-goal-evaluator.ts';
import { createPromptEvalUsageCollector } from './prompt-eval-usage.ts';
import { createDecisionEvalModel } from './scripts/decision-eval-model.ts';
import { buildDelegateOnceHistory } from './delegate-once-history.ts';
import type { OnceToolsTrial } from './once-tools-comparison.ts';

process.env.LANGCHAIN_TRACING_V2 = 'false';
process.env.LANGSMITH_TRACING = 'false';

const compareOnce = process.argv.includes('--compare-once');
// The manual model-call exhaustion fixture has no Supervisor to compare.
const available = budgetHandoffDataset.cases.filter(item => !compareOnce || item.input.scenario !== 'model-call-exhausted');
if (process.argv.includes('--list')) {
  console.log(JSON.stringify(available.map(item => ({ id: item.id, name: item.name })), null, 2));
} else {
  const repeats = Number(process.env.BUDGET_HANDOFF_EVAL_REPEATS ?? process.env.PROMPT_EVAL_REPEATS ?? 3);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Eval repeats must be an integer from 1 to 10.');
  const selection = (process.env.BUDGET_HANDOFF_EVAL_CASES ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const cases = available.filter(item => !selection.length || selection.includes(item.id) || selection.includes(item.name));
  if (!cases.length || selection.some(name => !cases.some(item => item.id === name || item.name === name))) throw new Error('Unknown eval case; use --list.');
  const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo/config.json');
  const stored = JSON.parse(readFileSync(configPath, 'utf8')) as { models: { defaultProfileId: string; profiles: Record<string, unknown> } };
  const subjectProfileId = process.env.BUDGET_HANDOFF_EVAL_PROFILE ?? process.env.PROMPT_EVAL_MODEL_PROFILE_ID ?? stored.models.defaultProfileId;
  const subject = createDecisionEvalModel({ profileId: subjectProfileId, role: 'subject' });
  const requestedJudge = process.env.BUDGET_HANDOFF_EVAL_JUDGE_PROFILE ?? process.env.PROMPT_EVAL_JUDGE_PROFILE_ID;
  const judge = requestedJudge ? createDecisionEvalModel({ profileId: requestedJudge, role: 'judge' })
    : Object.keys(stored.models.profiles).filter(id => id !== subjectProfileId)
      .map(id => createDecisionEvalModel({ profileId: id, role: 'judge' }))
      .find(candidate => candidate.metadata.fingerprint !== subject.metadata.fingerprint);
  if (!judge || judge.metadata.fingerprint === subject.metadata.fingerprint) throw new Error('An independent judge profile with a different fingerprint is required.');
  const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const harnessFiles = ['budget-handoff-evaluation.ts', 'model-call-exhaustion-evaluation.ts', 'budget-handoff.eval.ts',
    'datasets/budget-handoff.ts', 'once-tools-comparison.ts', 'delegate-once-history.ts'];
  const harnessHash = createHash('sha256');
  for (const name of harnessFiles) harnessHash.update(name).update(readFileSync(new URL(name, import.meta.url)));
  const outputDir = resolve(process.env.BUDGET_HANDOFF_EVAL_OUTPUT_DIR
    ?? `.eval-results/budget-handoff-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(outputDir, { recursive: true });
  const report = {
    reportVersion: 4, kind: 'budget-handoff', createdAt: new Date().toISOString(), revision,
    harnessHash: harnessHash.digest('hex'), datasetHash: createHash('sha256').update(JSON.stringify(cases)).digest('hex'),
    subject: subject.metadata, judge: judge.metadata,
    settings: { repeats, cases: cases.map(item => item.name), timeoutMs: 240_000,
      contextWatermarkRatio: 0.85,
      ...(compareOnce && { comparison: 'Fixed delegate_once, paired ticket and history, live Supervisor and Worker. A uses production tools. B omits the Supervisor-only binding hint. Both start with empty and parked plans.' }),
      acceptance: 'Require grounded results, actual tool effects, budget safety and consistent state. Work source, tool order, delegation counts and plan creation are diagnostic.',
      boundary: 'Context cases use the production Orchestrator graph with a scaled 16000-token child window and zero generation reserve. The model-call exhaustion case uses production createSubagent with a scaled two-call limit and controlled afterModel re-entry, then a manually driven fresh invocation; it does not exercise Supervisor scheduling. These are not provider-native million-token or default 100-call pressure tests. Evidence tools are synthetic; model decisions are real.' },
    results: [] as Array<Record<string, unknown>>,
  };
  const save = () => writeFileSync(join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  save();
  console.log(JSON.stringify({ event: 'start', subject: subject.metadata.profileId, judge: judge.metadata.profileId, repeats,
    cases: cases.map(item => item.name), report: join(outputDir, 'report.json') }));
  let failed = false;
  const evaluate = async (testCase: typeof cases[number], repeat: number, trial?: OnceToolsTrial) => {
    const comparison = trial ? { arm: trial.arm, history: trial.parked ? 'parked' : 'empty' } : {};
    const started = Date.now();
    console.log(JSON.stringify({ event: 'case.start', case: testCase.name, repeat, ...comparison }));
    try {
      const runCase = async () => {
        if (testCase.input.scenario === 'model-call-exhausted') {
          const executed = await runModelCallExhaustionCase({ input: testCase.input, model: subject.model });
          return { ...executed, invariants: evaluateModelCallExhaustionInvariants(executed.observation),
            briefingEvidence: [],
            attemptCount: executed.observation.attempts.length,
            contract: 'Real-model production createSubagent budget exhaustion with synthetic evidence tools and eval-only afterModel re-entry requesting one call beyond a two-call limit. A manually driven fresh invocation receives only the valid handoff. This case does not test Supervisor scheduling.' };
        }
        const executed = await runBudgetHandoffCase({ input: testCase.input, model: subject.model, trial });
        return { ...executed, invariants: evaluateBudgetHandoffInvariants(executed.observation, testCase.expected),
          briefingEvidence: executed.diagnostics.delegationBriefings,
          attemptCount: executed.observation.executions.length,
          contract: 'Evaluate the final answer and actual evidence from synthetic tools. A partial delivery alone cannot establish completion. Any execution strategy is valid if it achieves the requested outcome and respects the saved plan and budget guards.' };
      };
      const executed = await runCase();
      const invariants = executed.invariants;
      const evaluatorUsage = createPromptEvalUsageCollector();
      let judgment: Awaited<ReturnType<typeof evaluatePromptGoal>> | null = null;
      let evaluationError: string | null = null;
      if (!executed.observation.invocationError) {
        try {
          judgment = await evaluatePromptGoal({
            judge: { model: judge.model, method: judge.method, config: { callbacks: [evaluatorUsage.callback], signal: AbortSignal.timeout(120_000) } },
            contract: executed.contract,
            objective: testCase.expected.objective, acceptanceCriteria: testCase.expected.acceptanceCriteria,
            evidence: { ...executed.observation, runtimeEvents: executed.diagnostics.runtimeEvents,
              delegationBriefings: executed.briefingEvidence,
              referenceFacts: { report: 'EVIDENCE-6429', successfulVerification: 'VERIFY-3817', expectedTicket: executed.diagnostics.expectedTicket } },
            candidateOutput: executed.observation,
          });
        } catch (error) { evaluationError = error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
      }
      const passed = !executed.observation.invocationError && !evaluationError
        && invariants.every(item => item.passed) && Boolean(judgment?.scores.every(item => item.score === 1));
      const status = executed.observation.invocationError ? 'invoke_error' : evaluationError ? 'not_evaluable' : passed ? 'passed' : 'failed';
      const row = { case: testCase.name, repeat, ...comparison, status, passed, durationMs: Date.now() - started,
        invariants, judgment, evaluationError, observation: executed.observation, diagnostics: executed.diagnostics,
        usage: { subject: executed.usage, judge: evaluatorUsage.read() } };
      report.results.push(row);
      failed ||= !passed;
      const suffix = trial ? `-${comparison.history}-${trial.arm}` : '';
      writeFileSync(join(outputDir, `${testCase.name}-${repeat}${suffix}.json`), `${JSON.stringify(row, null, 2)}\n`);
      save();
      console.log(JSON.stringify({ event: 'case.end', case: testCase.name, repeat, ...comparison, status,
        failedInvariants: invariants.filter(item => !item.passed).map(item => item.key), evaluationError,
        attempts: executed.attemptCount, durationMs: row.durationMs }));
    } catch (error) {
      const row = { case: testCase.name, repeat, ...comparison, status: 'invoke_error', passed: false, durationMs: Date.now() - started,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
      report.results.push(row); failed = true; save();
      console.log(JSON.stringify({ event: 'case.end', ...row }));
    }
  };
  const parked = compareOnce ? await buildDelegateOnceHistory('plan') : undefined;
  for (const testCase of cases) {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      if (!compareOnce) {
        await evaluate(testCase, repeat);
        continue;
      }
      for (const history of [undefined, parked]) {
        const ticket = `ticket-${randomUUID()}`;
        const arms: OnceToolsTrial['arm'][] = repeat % 2 ? ['A', 'B'] : ['B', 'A'];
        await Promise.all(arms.map(arm => evaluate(testCase, repeat, { arm, ticket, parked: history })));
      }
    }
  }
  console.log(JSON.stringify({ event: 'complete', passed: report.results.filter(row => row.passed).length,
    total: report.results.length, report: join(outputDir, 'report.json') }));
  process.exitCode = failed ? 1 : 0;
}
