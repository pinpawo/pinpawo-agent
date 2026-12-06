import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { AIMessage, ToolMessage, type ContentBlock } from '@langchain/core/messages';
import { z } from 'zod/v4';
import { readCapabilityExecutionCall, readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { pendingDelegationSchema, selectedWorkSchema, type PendingDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { runSupervisorStateSchema } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { supervisorDeliveryClosureDataset } from '../datasets/supervisor-delivery-closure';
import { PromptEvalJudgeError } from '../prompt-goal-evaluator';
import { createClosureTextJudge, type ClosureTextJudge } from '../supervisor-delivery-closure-judge';
import { closureInput, scoreClosure } from '../supervisor-delivery-closure';
import { readSupervisorHandoff } from '../supervisor-fixtures';
import { createDecisionEvalModel } from './decision-eval-model';

const caseName = 'briefing-reuses-delivery';
const nonempty = z.string().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const archivedMessage = z.object({
  lc: z.literal(1),
  type: z.literal('constructor'),
  id: z.tuple([z.literal('langchain_core'), z.literal('messages'), z.enum(['AIMessage', 'ToolMessage'])]),
  kwargs: z.object({
    id: nonempty.optional(),
    content: z.union([z.string(), z.array(z.custom<ContentBlock>(value => z.object({ type: nonempty }).safeParse(value).success))]),
    additional_kwargs: z.record(z.string(), z.unknown()).optional(),
    tool_calls: z.array(z.object({
      id: nonempty.optional(), name: nonempty, args: z.record(z.string(), z.unknown()), type: z.literal('tool_call').optional(),
    })).optional(),
    tool_call_id: nonempty.optional(),
    name: nonempty.optional(),
    status: z.enum(['success', 'error']).optional(),
    artifact: z.unknown().optional(),
  }),
});
const archiveSchema = z.object({
  profileId: nonempty,
  judgeProfileId: nonempty,
  judgeFingerprint: nonempty,
  promptHash: digest,
  datasetHash: digest,
  input: z.unknown(),
  messages: z.array(archivedMessage),
  score: z.object({
    id: z.string().regex(/^briefing-reuses-delivery-\d+$/),
    passed: z.boolean(),
    score: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    max: z.literal(3),
    reasons: z.array(z.string()),
    assessment: z.unknown().optional(),
    plan: runSupervisorStateSchema.shape.plan,
    dispatch: z.union([z.record(z.string(), z.unknown()), z.null()]),
    handoffCallId: nonempty.nullable(),
    activity: z.object({
      attempts: z.array(z.object({ id: z.string().optional(), name: z.string().optional(), args: z.unknown().optional(), invalid: z.boolean() }).passthrough()),
      workerExecutions: z.literal(0),
    }),
  }),
});

function readMessage(message: z.infer<typeof archivedMessage>) {
  const { kwargs } = message;
  if (message.id[2] === 'AIMessage') return new AIMessage(kwargs);
  if (!kwargs.tool_call_id || !kwargs.name) throw new Error('Archived tool message is missing its call ID or tool name.');
  return new ToolMessage({ ...kwargs, tool_call_id: kwargs.tool_call_id, name: kwargs.name });
}

function archivedTrial(bytes: Buffer) {
  const archive = archiveSchema.parse(JSON.parse(bytes.toString('utf8')));
  const fixture = supervisorDeliveryClosureDataset.cases.find(candidate => candidate.name === caseName);
  if (!fixture || !isDeepStrictEqual(fixture.input, archive.input)) {
    throw new Error('Archived input differs from the current briefing-reuses-delivery fixture. Run the subject with the current goal and plan before grading its source evidence.');
  }
  const { id, dispatch, handoffCallId, plan, activity, ...originalScore } = archive.score;
  const input = closureInput(fixture.input, id);
  const messages = archive.messages.map(readMessage);
  if (readCapabilityExecutions(messages).length) throw new Error('Archived probe contains a Worker execution.');
  const last = messages.at(-1);
  const native = last && readCapabilityExecutionCall(last);
  let runPendingDelegation: PendingDelegation | null = null;
  if (dispatch && handoffCallId && native?.call.id === handoffCallId) {
    runPendingDelegation = pendingDelegationSchema.parse({
      ...selectedWorkSchema.parse(dispatch), runId: input.runId, taskId: input.taskId, toolCallId: handoffCallId,
    });
  } else if (dispatch !== null || handoffCallId !== null || native) {
    throw new Error('Archived handoff and final native call do not agree.');
  }
  const result = { messages, runSupervisorState: { plan }, runPendingDelegation };
  if (runPendingDelegation && !readSupervisorHandoff(result)) {
    throw new Error('Archived native call does not match the selected work and fixture scope.');
  }
  return {
    input, result, expected: fixture.expected, attempts: activity.attempts,
    provenance: {
      id,
      case: caseName,
      sourceSha256: createHash('sha256').update(bytes).digest('hex'),
      original: {
        profileId: archive.profileId, judgeProfileId: archive.judgeProfileId, judgeFingerprint: archive.judgeFingerprint,
        promptHash: archive.promptHash, datasetHash: archive.datasetHash, handoffCallId, ...originalScore,
      },
      expected: fixture.expected,
    },
  };
}

/** Rescore saved subject decisions without invoking a Supervisor or Worker. */
export async function rescoreDeliveryClosureArchive(bytes: Buffer, judge: ClosureTextJudge) {
  const { input, result, expected, attempts, provenance } = archivedTrial(bytes);
  try {
    return { ...provenance, score: await scoreClosure(input, result, expected, judge, attempts) };
  } catch (error) {
    if (!(error instanceof PromptEvalJudgeError)) throw error;
    return { ...provenance, evaluationError: { stage: 'closure-text-judge', error: error.name } };
  }
}

async function main() {
  const [path, ...extra] = process.argv.slice(2);
  if (!path || extra.length) throw new Error('Pass one per-case briefing-reuses-delivery JSON archive.');
  const profileId = process.env.PROMPT_EVAL_JUDGE_PROFILE_ID?.trim();
  if (!profileId) throw new Error('Set PROMPT_EVAL_JUDGE_PROFILE_ID to rescore Delivery Closure.');
  const bytes = readFileSync(path);
  const judge = createDecisionEvalModel({ profileId, role: 'judge' });
  const report = await rescoreDeliveryClosureArchive(bytes, createClosureTextJudge(judge));
  const scorerSha256 = createHash('sha256').update(readFileSync(new URL('../supervisor-delivery-closure.ts', import.meta.url))).digest('hex');
  console.log(JSON.stringify({ source: path, scorerSha256, judgeProfileId: profileId, judgeFingerprint: judge.metadata.fingerprint, ...report }));
  if (!('score' in report) || !report.score?.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
