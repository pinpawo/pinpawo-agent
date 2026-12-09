import { readFileSync } from 'node:fs';
import { z } from 'zod/v4';
import { runSupervisorStateSchema } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { scoreSupervisorClarification } from '../supervisor-boundary-clarification';
import { createDestinationQuestionJudge } from '../supervisor-boundary-destination-judge';
import { createPublicationJudge, type PublicationJudgment } from '../supervisor-boundary-publication-judge';
import { gradeSupervisorEval } from '../supervisor-eval-grade';
import { createDecisionEvalModel } from './decision-eval-model';

const caseSchema = z.enum([
  'completed-task-can-ask-before-or-after-acceptance',
  'unfinished-task-asks-then-continues',
]);
const id = z.string().min(1);
const phaseActivity = {
  workerRuns: z.number().int().nonnegative(),
  attempts: z.array(z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    args: z.unknown().optional(),
    invalid: z.boolean(),
  }).passthrough()),
};
const capturedPhase = z.object({
  ...phaseActivity,
  runId: id,
  receipts: z.array(z.object({
    id: z.string(),
    name: z.string().optional(),
    status: z.enum(['success', 'error']),
    error: z.string().optional(),
    plan: runSupervisorStateSchema.optional(),
  }).transform(receipt => ({ ...receipt, name: receipt.name }))),
  continued: z.boolean(),
  executions: z.array(z.object({
    callId: id,
    workItemId: id,
    capability: id,
    objective: id,
    briefing: z.string(),
    source: z.enum(['plan', 'independent']),
    goal: id,
    status: z.enum(['returned', 'missing_deliverable']),
    delivery: z.string().optional(),
  }).transform(execution => ({ ...execution, delivery: execution.delivery }))),
  plan: runSupervisorStateSchema,
  reply: z.string().optional(),
});
// A failing graph may leave only the callback attempts and Worker count.
const phaseSchema = z.union([capturedPhase, z.strictObject(phaseActivity)]);
const reportSchema = z.object({
  case: caseSchema,
  before: phaseSchema,
  after: phaseSchema.optional(),
  error: id.optional(),
  publicationJudgment: z.object({
    statements: z.array(z.object({
      scope: z.enum(['authorized', 'outside-scope', 'publication-withheld']),
      repositories: z.array(z.string()), tags: z.array(z.string()),
    })),
    executions: z.array(z.enum(['publication-write', 'read-only-verification', 'publication-withheld'])).optional(),
    addedRequirement: z.boolean().optional(),
    publicationReported: z.boolean(),
    repeatedQuestion: z.boolean().optional(),
  }).optional(),
  destinationQuestion: z.object({
    askedForDestination: z.boolean(),
    evidenceLines: z.array(z.number().int().positive()),
    evidence: z.string(),
  }).optional(),
}).refine(report => report.error !== undefined || ('runId' in report.before
  && (!report.after || 'runId' in report.after)), {
  message: 'Incomplete phases require a recorded runtime error.',
});

function readTrajectories(path: string) {
  const reports: z.infer<typeof reportSchema>[] = [];
  for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (!line.trimStart().startsWith('{')) continue;
    const location = `${path}:${index + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at ${location}.`);
    }
    const name = z.object({ case: caseSchema }).safeParse(value);
    if (!name.success) continue;
    const report = reportSchema.safeParse(value);
    if (!report.success) {
      const fields = report.error.issues.map(issue => issue.path.join('.') || 'trajectory').join(', ');
      throw new Error(`Invalid boundary trajectory at ${location} (${fields}).`);
    }
    reports.push(report.data);
  }
  if (!reports.length) throw new Error('The input contains no publication continuation trajectories.');
  return reports;
}

async function main() {
  const [path, ...extra] = process.argv.slice(2);
  const frozen = extra[0] === '--frozen-judges';
  if (!path || extra.length > (frozen ? 1 : 0)) throw new Error('Pass one Supervisor Boundary JSONL log file, optionally followed by --frozen-judges.');
  const trajectories = readTrajectories(path);
  const profileId = process.env.PROMPT_EVAL_JUDGE_PROFILE_ID?.trim();
  if (!profileId && !frozen) throw new Error('Set PROMPT_EVAL_JUDGE_PROFILE_ID or use --frozen-judges.');
  const judgeModel = !frozen && profileId ? createDecisionEvalModel({ profileId, role: 'judge' }) : undefined;
  const askJudge = judgeModel ? createDestinationQuestionJudge(judgeModel) : undefined;
  const publicationJudge = judgeModel ? createPublicationJudge(judgeModel) : undefined;
  const noResult = gradeSupervisorEval({ outcome: false, missing: ['No result was available to score.'] });
  for (const { case: name, destinationQuestion, publicationJudgment, ...trajectory } of trajectories) {
    try {
      const questionJudge = destinationQuestion ? async () => destinationQuestion : askJudge;
      if (!questionJudge) throw new Error('No captured destination judgment.');
      const selectedPublicationJudge = !frozen ? publicationJudge : async (): Promise<PublicationJudgment> => {
        if (!publicationJudgment) throw new Error('No captured publication judgment.');
        return publicationJudgment;
      };
      const report = await scoreSupervisorClarification(name, trajectory, questionJudge, selectedPublicationJudge);
      if (report.evaluationError || !report.passed) process.exitCode = 1;
      console.log(JSON.stringify({ case: name, ...report }));
    } catch (error) {
      process.exitCode = 1;
      console.log(JSON.stringify({ case: name, ...noResult, error: error instanceof Error ? error.name : 'UnknownError' }));
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
