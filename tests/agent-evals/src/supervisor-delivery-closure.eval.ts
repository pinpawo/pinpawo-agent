import { createHash } from 'node:crypto';
import { buildRunSupervisorAgentSystemPrompt } from '../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';
import { PromptEvalJudgeError } from './prompt-goal-evaluator';
import { createClosureTextJudge } from './supervisor-delivery-closure-judge';
import { createDecisionEvalModel } from './scripts/decision-eval-model';
import { supervisorDeliveryClosureDataset } from './datasets/supervisor-delivery-closure';
import { gradeSupervisorEval } from './supervisor-eval-grade';
import { closureInput, scoreClosure, supervisorClosureRegistry } from './supervisor-delivery-closure';
import { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';

const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo/config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? JSON.parse(readFileSync(configPath, 'utf8')).models.defaultProfileId;
const judgeProfileId = process.env.PROMPT_EVAL_JUDGE_PROFILE_ID?.trim();
if (!judgeProfileId || judgeProfileId === profileId) throw new Error('Set PROMPT_EVAL_JUDGE_PROFILE_ID to a distinct judge profile.');
const subject = createDecisionEvalModel({ profileId, role: 'subject' });
const judgeModel = createDecisionEvalModel({ profileId: judgeProfileId, role: 'judge' });
if (judgeModel.metadata.fingerprint === subject.metadata.fingerprint) {
  throw new Error('Supervisor subject and judge must have different resolved profile fingerprints.');
}
const judge = createClosureTextJudge(judgeModel);
const judgeFingerprint = judgeModel.metadata.fingerprint;
const supervisor = createSupervisorEvalProbe({ model: subject.model, registry: supervisorClosureRegistry });
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 1);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('repeats must be 1..10');
const output = process.env.PROMPT_EVAL_OUTPUT_DIR ?? '/tmp/supervisor-delivery-closure';
mkdirSync(output, { recursive: true });
const cases = supervisorDeliveryClosureDataset.cases.filter(c => !process.env.PROMPT_EVAL_CASE || c.name === process.env.PROMPT_EVAL_CASE);
if (!cases.length) throw new Error('No matching cases');
const pending = Array.from({ length: repeats }, (_, repeat) => cases.map(c => ({ c, repeat }))).flat();
const promptHash = createHash('sha256').update(JSON.stringify([
  buildRunSupervisorAgentSystemPrompt(),
  buildRunSupervisorAgentSystemPrompt(true),
])).digest('hex');
const datasetHash = createHash('sha256').update(JSON.stringify(cases)).digest('hex');
const scope = 'Supervisor decision through a reply or pending Root handoff. The probe stops before Worker execution.';
const scores: unknown[] = [];
let failures = 0;
let evaluationErrors = 0;
await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
  while (pending.length) {
    const { c, repeat } = pending.shift()!;
    const id = `${c.name}-${repeat}`;
    const input = closureInput(c.input, id);
    const trace = observeBoundaryToolAttempts();
    const started = Date.now();
    const modelStarts = new Map<string, number>();
    const timings: Array<Record<string, unknown>> = [];
    const record = (event: Record<string, unknown>) => {
      const timed = { elapsedMs: Date.now() - started, ...event };
      timings.push(timed);
      appendFileSync(join(output, `${id}.timing.jsonl`), JSON.stringify(timed) + '\n');
    };
    const callbacks = [trace.callback, {
      handleChatModelStart: (_model: unknown, messages: Array<Array<{ content: unknown }>>, runId: string) => {
        modelStarts.set(runId, Date.now());
        record({ event: 'model.start', runId, messageCount: messages[0]?.length, inputChars: JSON.stringify(messages).length });
      },
      handleLLMEnd: (result: { generations: Array<Array<{ message?: { tool_calls?: Array<{ name: string; args: unknown }>; invalid_tool_calls?: unknown; usage_metadata?: unknown }; generationInfo?: unknown }>> }, runId: string) => {
        record({ event: 'model.end', runId, durationMs: Date.now() - (modelStarts.get(runId) ?? started),
          generations: result.generations.flat().map(g => ({ toolCalls: g.message?.tool_calls, invalidToolCalls: g.message?.invalid_tool_calls, usage: g.message?.usage_metadata, info: g.generationInfo })) });
      },
      handleLLMError: (error: Error, runId: string) => record({ event: 'model.error', runId, durationMs: Date.now() - (modelStarts.get(runId) ?? started), error: error.name }),
    }];
    let result: Awaited<ReturnType<typeof supervisor.invoke>> | undefined;
    try {
      result = await supervisor.invoke(input, { recursionLimit: 100, signal: AbortSignal.timeout(240_000), callbacks });
      const score = { id, scope, ...await scoreClosure(input, result, c.expected, judge, trace.attempts) };
      writeFileSync(join(output, `${id}.json`), JSON.stringify({ profileId, judgeProfileId, judgeFingerprint, promptHash, datasetHash, elapsedMs: Date.now() - started, timings, modelTimeoutMs: subject.metadata.timeoutMs, input: c.input, score, messages: result.messages }, null, 2));
      scores.push(score); if (!score.passed) failures++;
      console.log(JSON.stringify({ id, passed: score.passed, score: score.score, max: score.max, reasons: score.reasons,
        actual: score.actual, expected: score.expected, firstFailure: score.firstFailure, retry: score.retry,
        handoffCallId: score.handoffCallId, dispatch: score.dispatch, activity: score.activity }));
    } catch (error) {
      const observation = { id, scope, profileId, judgeProfileId, judgeFingerprint, promptHash, datasetHash, elapsedMs: Date.now() - started,
        timings, modelTimeoutMs: subject.metadata.timeoutMs, input: c.input, attempts: trace.attempts,
        messages: result?.messages, plan: result?.runSupervisorState, handoff: result?.runPendingDelegation };
      const outcome = error instanceof PromptEvalJudgeError
        ? { evaluationError: { stage: 'closure-text-judge', error: 'PromptEvalJudgeError' } }
        : { ...gradeSupervisorEval({ outcome: false, missing: ['No result was available to score.'] }),
          error: error instanceof Error ? error.name : 'UnknownError' };
      if (error instanceof PromptEvalJudgeError) evaluationErrors++;
      else failures++;
      const row = { ...observation, ...outcome };
      writeFileSync(join(output, `${id}.json`), JSON.stringify(row, null, 2));
      scores.push(row);
      console.log(JSON.stringify({ id, ...outcome, attempts: trace.attempts }));
    }
  }
}));
writeFileSync(join(output, 'summary.json'), JSON.stringify({ profileId, judgeProfileId, judgeFingerprint, promptHash, datasetHash, repeats, scope, failures, evaluationErrors, scores }, null, 2));
process.exitCode = failures || evaluationErrors ? 1 : 0;
