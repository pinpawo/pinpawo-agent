import { readDelegationDeliveries } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { withScriptedDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { PLAN_REQUEST_TOOL_NAME } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import type { AgentModels } from '../../../../packages/pet-agent/src/types/agent';
import {
  createOrchestratorGraph,
  buildOrchestratorRunInput,
  ORCHESTRATOR_RECURSION_LIMIT,
} from '../../../../packages/pet-agent/src/agent/createAgentRuntime';
import { buildReviewSpec } from '../../../../packages/pet-agent/src/types/reviewSpec';
import { randomUUID } from 'node:crypto';
import { readMessageText } from '../../../../packages/pet-agent/src/utils/messages';
import {
  mainConversationMessages,
} from '../../../../packages/pet-agent/src/agent/messages/index';
import {
  defineCapability,
  defineInstructionDocument,
} from '../../../../packages/pet-agent/src/types/capability';
import { defineToolkit } from '../../../../packages/pet-agent/src/types/toolkit';
import {
  toolReviewRejectRuntimeDataset,
  type ToolReviewRejectRuntimeExpected,
  type ToolReviewRejectRuntimeInput,
} from '../datasets/tool-review-reject-runtime.ts';
import { resolveLangfuseConfig } from './langfuse-api.ts';
import { writeLangfuseEvalResult } from './langfuse-eval-writer.ts';
import { LangfuseV4Runtime, createLangfuseV4Runtime } from './langfuse-v4-runtime.ts';

type ScoreResult = {
  key: string;
  score: number;
  comment?: string;
};

type EvalOutput = {
  interrupted: boolean;
  firstReviewId: string | null;
  finalInterrupt: boolean;
  toolRunCount: number;
  rejectedToolResultSeenBySubagent: boolean;
  handoffPresent: boolean;
  handoffText: string;
  authorizationCount: number;
  finalReply: string;
};

type EvalRow = {
  id: string;
  name: string;
  suite: string;
  tags: string[];
  ok: boolean;
  durationMs: number;
  scores: ScoreResult[];
  output: Partial<EvalOutput>;
  error?: string;
};

const scoreKeys = [
  'interrupted_correct',
  'final_interrupt_correct',
  'tool_run_count_correct',
  'rejected_tool_result_seen_by_subagent',
  'handoff_correct',
  'authorization_count_correct',
  'final_announce_correct',
];

function splitList(value: string | undefined): string[] {
  return value?.split(',')
    .map((item) => item.trim())
    .filter(Boolean) ?? [];
}

function selectedCases() {
  const requested = new Set(splitList(process.env.EVAL_CASES));
  if (requested.size === 0) return toolReviewRejectRuntimeDataset.cases;
  return toolReviewRejectRuntimeDataset.cases.filter((testCase) =>
    requested.has(testCase.id) || requested.has(testCase.name),
  );
}

function compactError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 800);
  }
  return String(error).slice(0, 800);
}

function createRouteModel(goal: string): AgentModels['act'] {
  return {
    invoke: async () => new AIMessage('任务已完成。'),
    bindTools: () => ({
      invoke: async () => new AIMessage({
        content: '',
        tool_calls: [{
          id: 'tool-review-eval-plan-request',
          name: PLAN_REQUEST_TOOL_NAME,
          args: { goal },
        }],
      }),
    }),
  } as unknown as AgentModels['act'];
}

function createGoalCreationModel(): AgentModels['act'] {
  return {
    invoke: async () => new AIMessage('完成当前需要工具执行的用户请求。'),
  } as unknown as AgentModels['act'];
}

class ToolReviewRejectSubagentModel extends BaseChatModel {
  private invocationCount = 0;

  constructor(
    private readonly reviewedTool: string,
    private readonly firstToolCall: ToolReviewRejectRuntimeInput['firstToolCall'],
    private readonly finalResponse: string,
  ) {
    super({});
  }

  _llmType() {
    return 'tool-review-reject-eval';
  }

  bindTools() {
    return this;
  }

  async _generate() {
    this.invocationCount += 1;
    const message = this.invocationCount === 1
      ? new AIMessage({
          content: '',
          tool_calls: [{
            id: this.firstToolCall.id,
            name: this.reviewedTool,
            args: this.firstToolCall.args,
          }],
        })
      : new AIMessage(this.finalResponse);
    return {
      generations: [{
        text: message.text,
        message,
      }],
    };
  }
}

function createSubagentInputRecorder() {
  const subagentInputs: BaseMessage[][] = [];
  return {
    subagentInputs,
    callbacks: [{
      handleChatModelStart: (_llm: unknown, messages: BaseMessage[][]) => {
        subagentInputs.push(...messages);
      },
    }],
  };
}

function readInterruptPayload(value: unknown): {
  kind?: unknown;
  reviews?: Array<{ review?: { id?: string } }>;
} | null {
  return value && typeof value === 'object'
    ? value as { kind?: unknown; reviews?: Array<{ review?: { id?: string } }> }
    : null;
}

function readLastText(messages: BaseMessage[]): string {
  const message = messages.at(-1);
  return message ? readMessageText(message) : '';
}

async function target(input: ToolReviewRejectRuntimeInput): Promise<EvalOutput> {
  let toolRunCount = 0;
  const reviewedTool = tool(async ({ command }: { command: string }) => {
    toolRunCount += 1;
    return `ran ${command}`;
  }, {
    name: input.reviewedTool,
    description: 'reviewed shell command',
    schema: z.object({ command: z.string() }),
  });

  const toolkits = [defineToolkit({
    name: 'eval_general',
    description: 'Mock general tools for reviewed tool-call rejection eval.',
    tools: [{
      tool: reviewedTool,
      review: {
          request: () => buildReviewSpec({
            view: { kind: 'plain', body: `Approve ${input.reviewedTool}?` },
            options: [
              {
                id: 'approve',
                label: 'Approve',
                decision: { type: 'approve' },
              },
              {
                id: input.rejectOptionId,
                label: 'Reject',
                decision: { type: 'reject' },
              },
            ],
          }),
      },
    }],
  })];

  const capability = defineCapability({
    name: 'general',
    description: 'Execute the reviewed tool rejection eval task.',
    uses: ['eval_general'],
    instructions: defineInstructionDocument({
      content: 'Use the requested reviewed tool and respond to rejection feedback.',
    }),
  });
  const registry = compileAgentRegistry({ capabilities: [capability], toolkits });
  const routeModel = createRouteModel(input.userMessage);
  const subagentModel = new ToolReviewRejectSubagentModel(
    input.reviewedTool,
    input.firstToolCall,
    input.subagentFinalResponse,
  );
  const graph = createOrchestratorGraph({
    models: {
      act: routeModel,
      decision: createGoalCreationModel(),
      observe: routeModel,
      subagent: subagentModel,
    },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: withScriptedDelegation({
      async invoke(supervisorInput) {
        return supervisorInput.mode === 'boundary'
          ? {
            name: 'review_current', args: {
              completed: true,
              reason: 'Current task delivery is evidenced.',
              reply: input.subagentFinalResponse
            }
          }
          : {
            name: 'submit_work', args: {
              source: 'plan',
              tasks: [{
                capability: 'general',
                objective: input.delegatedTask,
              }]
            }
          };
      },
    }),
  });
  const recorder = createSubagentInputRecorder();
  const config = {
    callbacks: recorder.callbacks,
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT,
    configurable: {
      thread_id: `eval-tool-review-reject-${Date.now()}-${randomUUID()}`,
      registry,
    },
  };

  const interrupted = await graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(input.userMessage)]),
    config,
  ) as { __interrupt__?: Array<{ id?: string; value?: unknown }> };
  const interrupt = interrupted.__interrupt__?.[0];
  const payload = readInterruptPayload(interrupt?.value);
  const firstReviewId = payload?.reviews?.[0]?.review?.id ?? null;
  if (!interrupt?.id || !firstReviewId) {
    return {
      interrupted: Boolean(interrupt),
      firstReviewId,
      finalInterrupt: false,
      toolRunCount,
      rejectedToolResultSeenBySubagent: false,
      handoffPresent: false,
      handoffText: '',
      authorizationCount: 0,
      finalReply: '',
    };
  }

  const resumedRun = await graph.streamEvents(new Command({
    resume: {
      [interrupt.id]: {
        decisions: [{
          reviewId: firstReviewId,
          selectedOptionId: input.rejectOptionId,
        }],
      },
    },
  }), { version: 'v3', ...config });
  for await (const _event of resumedRun) {
    // Drain the stream so the final graph output is materialized.
  }
  const finalState = await resumedRun.output as {
    __interrupt__?: unknown;
    messages?: BaseMessage[];
    sessionToolAuthorizations?: { records?: unknown[] };
  };
  const messages = Array.isArray(finalState.messages)
    ? finalState.messages
    : [];
  const resumedSubagentInput = recorder.subagentInputs.at(-1) ?? [];
  const rejectedToolResultSeenBySubagent = resumedSubagentInput.some((message) =>
    ToolMessage.isInstance(message)
    && message.tool_call_id === input.firstToolCall.id);
  const handoffText = readDelegationDeliveries(messages).at(-1)?.text ?? '';

  return {
    interrupted: true,
    firstReviewId,
    finalInterrupt: Array.isArray(finalState.__interrupt__)
      ? finalState.__interrupt__.length > 0
      : Boolean(finalState.__interrupt__),
    toolRunCount,
    rejectedToolResultSeenBySubagent,
    handoffPresent: Boolean(handoffText),
    handoffText,
    authorizationCount: finalState.sessionToolAuthorizations?.records?.length ?? 0,
    finalReply: readLastText(messages),
  };
}

function exactScore(
  key: string,
  actual: unknown,
  expected: unknown,
): ScoreResult {
  return {
    key,
    score: Object.is(actual, expected) ? 1 : 0,
    comment: Object.is(actual, expected)
      ? `Correct: ${String(actual)}`
      : `Expected ${String(expected)}, got ${String(actual)}`,
  };
}

function finalAnnounceScore(
  output: Partial<EvalOutput>,
  expected: ToolReviewRejectRuntimeExpected,
): ScoreResult {
  const text = output.handoffText ?? '';
  const missing = expected.expectedFinalAnnounceIncludes.filter((item) => !text.includes(item));
  return {
    key: 'final_announce_correct',
    score: missing.length === 0 ? 1 : 0,
    comment: missing.length === 0
      ? 'Subagent final announce contains all expected result terms.'
      : `Missing terms in final handoff announce: ${missing.join(', ')}`,
  };
}

function runEvaluators(
  output: Partial<EvalOutput>,
  expected: ToolReviewRejectRuntimeExpected,
): ScoreResult[] {
  return [
    exactScore('interrupted_correct', output.interrupted, expected.expectedInterrupted),
    exactScore('final_interrupt_correct', output.finalInterrupt, expected.expectedFinalInterrupt),
    exactScore('tool_run_count_correct', output.toolRunCount, expected.expectedToolRunCount),
    exactScore(
      'rejected_tool_result_seen_by_subagent',
      output.rejectedToolResultSeenBySubagent,
      expected.expectedRejectedToolResultSeenBySubagent,
    ),
    exactScore('handoff_correct', output.handoffPresent, expected.expectedHandoffPresent),
    exactScore('authorization_count_correct', output.authorizationCount, expected.expectedAuthorizationCount),
    finalAnnounceScore(output, expected),
  ];
}

function scorePasses(score: ScoreResult): boolean {
  return score.score === 1;
}

async function writeLangfuseResult(params: {
  runtime: LangfuseV4Runtime;
  runName: string;
  testCase: typeof toolReviewRejectRuntimeDataset.cases[number];
  row: EvalRow;
}) {
  await writeLangfuseEvalResult({
    runtime: params.runtime,
    datasetName: toolReviewRejectRuntimeDataset.name,
    runName: params.runName,
    traceName: 'tool-review-reject-runtime-eval',
    testCase: params.testCase,
    output: params.row.output,
    scores: params.row.scores,
    durationMs: params.row.durationMs,
    error: params.row.error,
    metadata: { ok: params.row.ok },
  });
}

function printSummary(rows: EvalRow[]) {
  console.log('\n=== Langfuse tool-review reject eval complete ===');
  console.log(`Cases: ${rows.filter((row) => row.ok).length}/${rows.length} passed`);

  console.log('\nBy score dimension:');
  for (const key of scoreKeys) {
    const scores = rows.flatMap((row) => row.scores.filter((score) => score.key === key));
    const passed = scores.filter(scorePasses).length;
    console.log(`${key}: ${passed}/${scores.length} passed`);
  }

  const failed = rows.filter((row) => !row.ok);
  if (failed.length === 0) return;

  console.log('\nFailures:');
  for (const row of failed) {
    const failedScores = row.scores.filter((score) => !scorePasses(score));
    const comments = failedScores.map((score) => `${score.key}: ${score.comment ?? score.score}`).join(' | ');
    console.log(`- ${row.name}: ${row.error ?? comments}`);
  }
}

async function main() {
  const config = resolveLangfuseConfig();
  const runtime = createLangfuseV4Runtime(config);
  const cases = selectedCases();
  if (cases.length === 0) {
    throw new Error(`No eval cases selected. EVAL_CASES=${process.env.EVAL_CASES ?? '(unset)'}`);
  }

  const runName = process.env.LANGFUSE_RUN_NAME
    || `tool-review-reject-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  console.log(`Running Langfuse tool-review reject eval: ${runName}`);
  console.log(`Dataset: ${toolReviewRejectRuntimeDataset.name}`);
  console.log(`Langfuse: ${config.baseUrl}`);
  console.log(`Cases: ${cases.length}\n`);

  const rows: EvalRow[] = [];
  let uploadFailures = 0;
  for (const testCase of cases) {
    const started = performance.now();
    let row: EvalRow;
    try {
      const output = await target(testCase.input);
      const scores = runEvaluators(output, testCase.expected);
      row = {
        id: testCase.id,
        name: testCase.name,
        suite: testCase.suite,
        tags: testCase.tags,
        ok: scores.every(scorePasses),
        durationMs: Math.round(performance.now() - started),
        scores,
        output,
      };
    } catch (error) {
      row = {
        id: testCase.id,
        name: testCase.name,
        suite: testCase.suite,
        tags: testCase.tags,
        ok: false,
        durationMs: Math.round(performance.now() - started),
        scores: [{ key: 'run_error', score: 0, comment: compactError(error) }],
        output: {},
        error: compactError(error),
      };
    }
    rows.push(row);
    console.log(`[${row.error ? 'ERROR' : row.ok ? 'PASS' : 'FAIL'}] ${testCase.name} (${row.durationMs}ms)${row.error ? `: ${row.error}` : ''}`);
    try {
      await writeLangfuseResult({ runtime, runName, testCase, row });
    } catch (error) {
      uploadFailures += 1;
      console.log(`[UPLOAD ERROR] ${testCase.name}: ${compactError(error)}`);
    }
  }

  printSummary(rows);
  console.log(`Uploads: ${rows.length - uploadFailures}/${rows.length} succeeded`);
  await runtime.shutdown();
  if (rows.some((row) => !row.ok) || uploadFailures > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
