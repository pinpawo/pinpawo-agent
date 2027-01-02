import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  AIMessage,
  HumanMessage,
  BaseMessage,
  ToolMessage,
} from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  buildOrchestratorRunInput,
  compileAgentRegistry,
  createOrchestratorGraph,
} from '../../../../packages/pet-agent/src/agent/createAgentRuntime.ts';
import {
  EVIDENCE_LANE,
  getAgentMessageLane,
  getAgentMessageDelegationId,
  getAgentMessageRunId,
  isPublicConversationMessage,
} from '../../../../packages/pet-agent/src/agent/messages/index.ts';
import { readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence/index.ts';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/index.ts';
import { readCapabilityExecutionPairs } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts';
import type { OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state.ts';
import { readMessageText, readMessageToolCalls } from '../../../../packages/pet-agent/src/utils/messages.ts';
import type { AgentModels } from '../../../../packages/pet-agent/src/types/agent.ts';
import {
  defineInstructionDocument,
  type AgentCapability,
} from '../../../../packages/pet-agent/src/types/capability.ts';
import type { ProviderTokenUsage } from '../../../../packages/pet-agent/src/agent/tokenUsage.ts';
import type { StructuredOutputMethod } from '../../../../packages/pet-agent/src/utils/structuredOutput.ts';
import {
  orchestratorLifecycleCompositionDataset,
  type LifecycleCompositionCapabilityProfile,
  type LifecycleCompositionTurn,
} from '../datasets/orchestrator-lifecycle-composition.ts';
import {
  evaluateLifecycleLaneIsolation,
  LifecycleCompositionEvidenceUnavailableError,
  scoreLifecycleComposition,
  type LifecycleCompositionGrade,
  type LifecycleCompositionOperation,
  type LifecycleCompositionInvariant,
} from '../lifecycle-composition-evaluation.ts';
import { createLifecycleWorkerFixture } from '../lifecycle-worker-fixture.ts';
import type { PromptEvalJudge } from '../prompt-goal-evaluator.ts';
import {
  createPromptEvalUsageCollector,
  estimatePromptEvalCost,
} from '../prompt-eval-usage.ts';
import type {
  PromptEvalModelMetadata,
  PromptEvalRevision,
} from '../prompt-eval-report.ts';
import { createDecisionEvalModel } from './decision-eval-model.ts';

const DEFAULT_REPEATS = 3;
const EVALUATOR_VERSION = 'lifecycle-outcome-v1';
export const LIFECYCLE_COMPOSITION_REPORT_VERSION = 3 as const;

const TURN_TIMEOUT_MS = 600_000;
const JUDGE_TIMEOUT_MS = 300_000;

type ModelRole = 'entry' | 'supervisor' | 'worker';
type ModelRequest = {
  role: ModelRole;
  delegationId?: string;
  privateToolPairs: Array<{
    name: string;
    toolCallId: string;
    requestMessageId?: string;
    resultMessageId?: string;
  }>;
  toolCalls: ReturnType<typeof readMessageToolCalls>;
};

type LifecycleTurnOutput = {
  userMessage: string;
  assistantMessages: string[];
  modelRequests: ModelRequest[];
  operations: LifecycleCompositionOperation[];
  delegations: ReturnType<typeof collectDelegations>;
};

type LifecycleRunResult = {
  caseId: string;
  caseName: string;
  repeat: number;
  objective: string;
  status: 'scored' | 'fixture_unavailable' | 'judge_error' | 'invoke_error';
  grade: LifecycleCompositionGrade | null;
  turns: LifecycleTurnOutput[];
  diagnostics: LifecycleCompositionInvariant[];
  durationMs: number;
  usage: {
    subject: ProviderTokenUsage | null;
    evaluator: ProviderTokenUsage | null;
  };
  error: string | null;
};

export type LifecycleCompositionReport = {
  reportVersion: typeof LIFECYCLE_COMPOSITION_REPORT_VERSION;
  kind: 'orchestrator-lifecycle-composition';
  createdAt: string;
  revision: PromptEvalRevision;
  model: PromptEvalModelMetadata;
  structuredOutputMethod: 'not-applicable';
  evaluator: {
    version: typeof EVALUATOR_VERSION;
    model: PromptEvalModelMetadata;
    structuredOutputMethod: StructuredOutputMethod | 'provider-default';
  };
  selection: {
    dataset: string;
    group?: 'standard' | 'long-e2e' | 'all';
    cases: string[];
    repeats: number;
  };
  results: LifecycleRunResult[];
  summaries: Array<{ caseId: string; caseName: string } & ReturnType<typeof summarize>>;
  totals: ReturnType<typeof summarize>;
  usage: {
    subject: ProviderTokenUsage | null;
    evaluator: ProviderTokenUsage | null;
    estimatedCostUsd: number | null;
  };
};

export function createLifecycleCompositionReport(input: Omit<
  LifecycleCompositionReport,
  'reportVersion' | 'kind' | 'createdAt'
>): LifecycleCompositionReport {
  return {
    reportVersion: LIFECYCLE_COMPOSITION_REPORT_VERSION,
    kind: 'orchestrator-lifecycle-composition',
    createdAt: new Date().toISOString(),
    ...input,
  };
}

const standardCapabilities: AgentCapability[] = [
  {
    name: 'general',
    description: 'Default executor for ordinary tasks that do not require a more specialized Capability.',
    uses: ['lifecycle_fixture'],
    instructions: defineInstructionDocument({
      content: 'Complete the requested task using the available tools and conversation evidence.',
    }),
  },
  {
    name: 'workspace_analysis',
    description: [
      'Inspect and analyze repositories, workspace files, configuration, dependencies, risks, and deployment state.',
      'Keywords: 检查|调查|读取|项目|工作区|配置|发布|部署|staging|auth|结构|风险|状态',
    ].join(' '),
    uses: ['lifecycle_fixture'],
    instructions: defineInstructionDocument({
      content: 'Inspect the requested workspace state and report grounded findings.',
    }),
  },
  {
    name: 'code_change',
    description: [
      'Modify or refactor code and verify the change with relevant tests.',
      'Keywords: 修改|重构|修复|测试|验证|auth|支付|舍入|代码',
    ].join(' '),
    uses: ['lifecycle_fixture'],
    instructions: defineInstructionDocument({
      content: 'Implement the requested code change and verify it before reporting completion.',
    }),
  },
];

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function splitNullList(value: string): string[] {
  return value.split('\0').map((item) => item.trim()).filter(Boolean);
}

function hashWorkingTreeDiff(changedPaths: string[]): string {
  const hash = createHash('sha256');
  hash.update(execFileSync('git', ['diff', '--binary', 'HEAD']));
  const untracked = new Set(splitNullList(execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' },
  )));
  for (const path of changedPaths) {
    if (!untracked.has(path)) continue;
    hash.update(`\0${path}\0`);
    hash.update(readFileSync(resolve(path)));
  }
  return hash.digest('hex');
}

function readRevision(): PromptEvalRevision {
  const commit = execFileSync(
    'git',
    ['rev-parse', 'HEAD'],
    { encoding: 'utf8' },
  ).trim();
  const changedPaths = [
    ...splitNullList(execFileSync('git', ['diff', '--name-only', '-z', 'HEAD'], { encoding: 'utf8' })),
    ...splitNullList(execFileSync(
      'git',
      ['ls-files', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8' },
    )),
  ].filter((value, index, values) => values.indexOf(value) === index).sort();
  const dirty = changedPaths.length > 0;
  if (dirty && process.env.PROMPT_EVAL_ALLOW_DIRTY !== '1') {
    throw new Error(
      'Lifecycle composition eval requires a clean working tree. Commit the candidate or set PROMPT_EVAL_ALLOW_DIRTY=1.',
    );
  }
  return {
    commit,
    harnessCommit: process.env.PROMPT_EVAL_HARNESS_REVISION ?? (dirty ? 'working-tree' : commit),
    dirty,
    workingTreeDiffSha256: dirty ? hashWorkingTreeDiff(changedPaths) : null,
    changedPaths,
  };
}

/** Record the messages actually supplied to each bound model without changing them. */
function recordModel(
  model: AgentModels['act'],
  role: ModelRole,
  requests: ModelRequest[],
  fixtureToolNames: ReadonlySet<string>,
): AgentModels['act'] {
  function watch<T extends object>(runnable: T): T {
    return new Proxy(runnable, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (property === 'bindTools') return (...args: unknown[]) => watch(value.apply(target, args));
        if (property !== 'invoke') return value.bind(target);
        return async (input: unknown, config?: unknown) => {
          const messages = Array.isArray(input) ? input.filter(BaseMessage.isInstance) : [];
          const briefing = messages.filter(isDelegationBriefingMessage).at(-1);
          const delegationId = briefing ? getAgentMessageDelegationId(briefing) : null;
          // Supervisor can inspect published Note batches. Entry and new Workers
          // must never receive these tools as native pairs.
          const published = role === 'supervisor' ? readPublishedNotes(messages) : [];
          const calls = new Map<string, { name: string; requestMessageId?: string }>();
          const request: ModelRequest = {
            role,
            ...(delegationId && { delegationId }),
            privateToolPairs: messages.flatMap((message) => {
              if (AIMessage.isInstance(message)) {
                for (const call of message.tool_calls ?? []) {
                  if (call.id && fixtureToolNames.has(call.name)) calls.set(call.id, { name: call.name, requestMessageId: message.id });
                }
              }
              if (!ToolMessage.isInstance(message)) return [];
              const call = calls.get(message.tool_call_id);
              if (!call || (message.name && call.name !== message.name)) return [];
              calls.delete(message.tool_call_id);
              if (getAgentMessageLane(message) === EVIDENCE_LANE && published.some(note =>
                note.message_id === call.requestMessageId && note.scope.delegationId === getAgentMessageDelegationId(message)
                && note.results.some(result => result.tool_call_id === message.tool_call_id && result.content === message.text))) return [];
              return [{ ...call, toolCallId: message.tool_call_id, resultMessageId: message.id }];
            }),
            toolCalls: [],
          };
          requests.push(request);
          const response = await value.call(target, input, config);
          request.toolCalls = readMessageToolCalls(response);
          return response;
        };
      },
    });
  }
  return watch(model);
}

function collectDelegations(state: OrchestratorStateType) {
  return readCapabilityExecutionPairs(state.messages)
    .filter(({ metadata }) => metadata.runId === state.runId)
    .map(({ call, metadata, record }) => ({
      toolCallId: call.id,
      runId: metadata.runId,
      ...(record.kind === 'executed' ? {
        workItemId: record.execution.workItemId,
        delegationId: record.execution.delegationId,
        capability: record.execution.capability,
        objective: record.execution.task,
        briefing: record.execution.briefing,
        result: record.result,
      } : { workItemId: record.workItemId, result: 'rejected' as const }),
    }));
}

function addUsage(
  current: ProviderTokenUsage | null,
  next: ProviderTokenUsage | null,
): ProviderTokenUsage | null {
  if (!next) return current;
  return {
    inputTokens: (current?.inputTokens ?? 0) + next.inputTokens,
    outputTokens: (current?.outputTokens ?? 0) + next.outputTokens,
    totalTokens: (current?.totalTokens ?? 0) + next.totalTokens,
  };
}

function sumKnownCosts(
  subjectCost: number | null,
  evaluatorCost: number | null,
): number | null {
  if (subjectCost === null || evaluatorCost === null) return null;
  return Number((subjectCost + evaluatorCost).toFixed(8));
}

export async function runLifecycleCase(params: {
  testCase: typeof orchestratorLifecycleCompositionDataset.cases[number];
  repeat: number;
  subjectModel: AgentModels['act'];
  judge: PromptEvalJudge;
  subjectMetadata?: Record<string, unknown>;
}): Promise<LifecycleRunResult> {
  const { testCase, repeat, subjectModel, judge } = params;
  const started = performance.now();
  const subjectUsage = createPromptEvalUsageCollector();
  const evaluatorUsage = createPromptEvalUsageCollector();
  const fixture = createLifecycleWorkerFixture({ board: testCase.input.turns.some(turn => turn.fixture === 'report-board') });
  const requests: ModelRequest[] = [];
  const toolNames = new Set(fixture.toolkit.tools.map(({ tool }) => tool.name));
  const supervisor = recordModel(subjectModel, 'supervisor', requests, toolNames);
  const capabilities = testCase.input.capabilityProfile === 'standard' ? standardCapabilities : [];
  const graph = createOrchestratorGraph({
    models: {
      act: supervisor,
      answer: recordModel(subjectModel, 'entry', requests, toolNames),
      observe: supervisor,
      subagent: recordModel(subjectModel, 'worker', requests, toolNames),
    },
    checkpoint: new MemorySaver(),
  });
  const registry = compileAgentRegistry({ capabilities, toolkits: capabilities.length ? [fixture.toolkit] : [] });
  const configurable = {
    thread_id: `lifecycle-${testCase.name}-${repeat}-${Date.now()}`,
    registry,
    allowedCapabilityNames: capabilities.map(({ name }) => name),
  };
  const turns: LifecycleTurnOutput[] = [];
  let finalState: OrchestratorStateType | undefined;
  let status: LifecycleRunResult['status'] = 'invoke_error';
  let grade: LifecycleCompositionGrade | null = null;
  let error: string | null = null;

  function captureTurn(turn: LifecycleCompositionTurn, runId: string, requestStart: number, operationStart: number) {
    const state = finalState?.runId === runId ? finalState : undefined;
    const assistantMessages = state ? state.messages
      .filter(message => AIMessage.isInstance(message) && isPublicConversationMessage(message)
        && getAgentMessageRunId(message) === runId)
      .map(message => readMessageText(message).trim()).filter(Boolean) : [];
    const operations: LifecycleCompositionOperation[] = fixture.operations.slice(operationStart)
      .map(({ tool, target, status, result }) => ({ tool, target, status, result }));
    if (!capabilities.length) {
      operations.push({ tool: 'fixture_capabilities', target: 'workspace', status: 'blocked',
        result: 'No workspace inspection or execution capability is available in this interaction.' });
    }
    turns.push({ userMessage: turn.userMessage, assistantMessages, operations,
      modelRequests: requests.slice(requestStart), delegations: state ? collectDelegations(state) : [] });
  }

  try {
    for (const turn of testCase.input.turns) {
      fixture.setTurn(turn);
      const requestStart = requests.length;
      const operationStart = fixture.operations.length;
      const input = buildOrchestratorRunInput([new HumanMessage(turn.userMessage)]);
      try {
        finalState = await graph.invoke(input, {
          context: { workdir: '/eval/workspace', systemPromptSections: [{ id: 'eval:environment', content: 'The available workspace tools are synthetic and their returned facts describe this evaluation workspace.' }] },
          configurable,
          callbacks: [subjectUsage.callback],
          metadata: params.subjectMetadata,
          recursionLimit: 80,
          signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
        });
        if (finalState.runTerminalError) throw new Error(finalState.runTerminalError.message);
      } catch (cause) {
        const snapshot = await graph.getState({ configurable }).catch(() => null);
        finalState = snapshot?.values as OrchestratorStateType | undefined;
        throw cause;
      } finally {
        captureTurn(turn, input.runId, requestStart, operationStart);
      }
    }
    status = 'judge_error';
    grade = await scoreLifecycleComposition({
      objective: testCase.expected.objective,
      acceptanceCriteria: testCase.expected.acceptanceCriteria,
      requiredAppliedOperation: testCase.expected.requiredAppliedOperation,
      turns,
    }, {
      ...judge,
      config: {
        ...judge.config,
        callbacks: [evaluatorUsage.callback],
        signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS),
      },
    });
    status = 'scored';
  } catch (cause) {
    if (cause instanceof LifecycleCompositionEvidenceUnavailableError) status = 'fixture_unavailable';
    error = (cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)).slice(0, 1000);
  }

  const diagnostics: LifecycleCompositionInvariant[] = [];
  if (finalState?.messages) {
    const diagnostic = evaluateLifecycleLaneIsolation(finalState.messages);
    const modelLeaks = requests.filter(request => request.role !== 'worker' && request.privateToolPairs.length > 0).length;
    // evaluateLifecycleLaneIsolation validates the batches in the Evidence lane above.
    const rootLeaks = finalState.messages.filter(message => getAgentMessageLane(message) !== EVIDENCE_LANE
      && (ToolMessage.isInstance(message) ? toolNames.has(message.name ?? '')
        : AIMessage.isInstance(message) && message.tool_calls?.some(call => toolNames.has(call.name)))).length;
    diagnostic.passed &&= modelLeaks === 0 && rootLeaks === 0;
    diagnostic.details += ` nonWorkerRequestsWithPrivatePairs=${modelLeaks} rootPrivateToolMessages=${rootLeaks}`;
    diagnostics.push(diagnostic);
  }
  return {
    caseId: testCase.id, caseName: testCase.name, repeat, objective: testCase.expected.objective,
    status, grade, turns, diagnostics,
    durationMs: Math.round(performance.now() - started),
    usage: { subject: subjectUsage.read(), evaluator: evaluatorUsage.read() },
    error,
  };
}

function summarize(results: LifecycleRunResult[], plannedRuns: number) {
  return {
    points: results.reduce((sum, { grade }) => sum + (grade?.score ?? 0), 0),
    maxScored: results.reduce((sum, { grade }) => sum + (grade?.max ?? 0), 0),
    maxPossible: plannedRuns * 3,
    passed: results.filter(({ grade }) => grade?.passed).length,
    scored: results.filter(({ status }) => status === 'scored').length,
    fixtureUnavailable: results.filter(({ status }) => status === 'fixture_unavailable').length,
    judgeErrors: results.filter(({ status }) => status === 'judge_error').length,
    invokeErrors: results.filter(({ status }) => status === 'invoke_error').length,
  };
}

export function selectLifecycleCompositionCases(groupInput?: string, requestedCases: readonly string[] = []) {
  const group = groupInput ?? (requestedCases.length ? 'all' : 'standard');
  if (group !== 'standard' && group !== 'long-e2e' && group !== 'all') {
    throw new Error('Invalid LIFECYCLE_EVAL_GROUP; expected standard, long-e2e, or all.');
  }
  const selectedCases = orchestratorLifecycleCompositionDataset.cases.filter(testCase => {
    const isLong = testCase.tags.includes('long_e2e');
    const inGroup = group === 'all' || (group === 'long-e2e' ? isLong : !isLong);
    return inGroup && (!requestedCases.length || requestedCases.includes(testCase.id) || requestedCases.includes(testCase.name));
  });
  if (!selectedCases.length || requestedCases.some(name => !selectedCases.some(testCase => testCase.id === name || testCase.name === name))) {
    throw new Error('No matching lifecycle composition case for one or more selected cases in this group.');
  }
  return { selectedCases, group } as const;
}

async function main() {
  const repeats = Number(process.env.LIFECYCLE_EVAL_REPEATS ?? DEFAULT_REPEATS);
  if (!Number.isInteger(repeats) || repeats <= 0) {
    throw new Error(`Invalid LIFECYCLE_EVAL_REPEATS: ${process.env.LIFECYCLE_EVAL_REPEATS ?? ''}`);
  }
  const { selectedCases, group } = selectLifecycleCompositionCases(
    process.env.LIFECYCLE_EVAL_GROUP,
    splitList(process.env.LIFECYCLE_EVAL_CASES),
  );
  const revision = readRevision();
  const subjectProfileId = (
    process.env.LIFECYCLE_EVAL_MODEL_PROFILE_ID
    ?? process.env.PROMPT_EVAL_MODEL_PROFILE_ID
  )?.trim();
  const judgeProfileId = (
    process.env.LIFECYCLE_EVAL_JUDGE_PROFILE_ID
    ?? process.env.PROMPT_EVAL_JUDGE_PROFILE_ID
  )?.trim();
  if (!subjectProfileId) {
    throw new Error(
      'LIFECYCLE_EVAL_MODEL_PROFILE_ID or PROMPT_EVAL_MODEL_PROFILE_ID is required.',
    );
  }
  if (!judgeProfileId) {
    throw new Error(
      'LIFECYCLE_EVAL_JUDGE_PROFILE_ID or PROMPT_EVAL_JUDGE_PROFILE_ID is required.',
    );
  }
  const modelConfig = createDecisionEvalModel({
    profileId: subjectProfileId,
    role: 'subject',
  });
  const judgeConfig = createDecisionEvalModel({
    profileId: judgeProfileId,
    role: 'judge',
  });
  if (modelConfig.metadata.fingerprint === judgeConfig.metadata.fingerprint) {
    throw new Error(
      'The lifecycle eval judge must have a different resolved profile fingerprint '
      + 'from the subject model.',
    );
  }
  const structuredOutputMethod = 'not-applicable' as const;
  console.log('Orchestrator lifecycle composition eval');
  console.log(`Revision: ${revision.commit}`);
  console.log(`Harness revision: ${revision.harnessCommit}`);
  console.log(`Model: ${modelConfig.label}`);
  console.log(`Judge: ${judgeConfig.label}`);
  console.log(`Subject structured output method: ${structuredOutputMethod}`);
  console.log(`Cases: ${selectedCases.length.toString()}`);
  console.log(`Repeats: ${repeats.toString()}`);

  const results: LifecycleRunResult[] = [];
  const defaultPath = resolve(
    '.eval-results', `lifecycle-composition-${revision.commit.slice(0, 12)}-${Date.now()}.json`,
  );
  const reportPath = resolve(process.env.LIFECYCLE_EVAL_REPORT_PATH ?? defaultPath);
  mkdirSync(dirname(reportPath), { recursive: true });

  function saveReport() {
    let subjectUsage: ProviderTokenUsage | null = null;
    let evaluatorUsage: ProviderTokenUsage | null = null;
    for (const result of results) {
      subjectUsage = addUsage(subjectUsage, result.usage.subject);
      evaluatorUsage = addUsage(evaluatorUsage, result.usage.evaluator);
    }
    const report = createLifecycleCompositionReport({
      revision,
      model: modelConfig.metadata,
      structuredOutputMethod,
      evaluator: {
        version: EVALUATOR_VERSION,
        model: judgeConfig.metadata,
        structuredOutputMethod: judgeConfig.method ?? 'provider-default',
      },
      selection: {
        dataset: orchestratorLifecycleCompositionDataset.name,
        group,
        cases: selectedCases.map(({ id }) => id),
        repeats,
      },
      results,
      summaries: selectedCases.map(({ id, name }) => ({
        caseId: id, caseName: name, ...summarize(results.filter(({ caseId }) => caseId === id), repeats),
      })),
      totals: summarize(results, selectedCases.length * repeats),
      usage: {
        subject: subjectUsage,
        evaluator: evaluatorUsage,
        estimatedCostUsd: sumKnownCosts(
          estimatePromptEvalCost(subjectUsage, modelConfig.pricing),
          estimatePromptEvalCost(evaluatorUsage, judgeConfig.pricing),
        ),
      },
    });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return report;
  }

  for (const testCase of selectedCases) {
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      const result = await runLifecycleCase({
        testCase,
        repeat,
        subjectModel: modelConfig.model,
        subjectMetadata: {
          modelProfileId: modelConfig.metadata.profileId,
          modelProfileFingerprint: modelConfig.metadata.fingerprint,
          promptEvalModelRole: 'subject',
        },
        judge: {
          model: judgeConfig.model,
          method: judgeConfig.method,
          config: { metadata: {
            modelProfileId: judgeConfig.metadata.profileId,
            modelProfileFingerprint: judgeConfig.metadata.fingerprint,
            promptEvalModelRole: 'judge',
          } },
        },
      });
      results.push(result);
      saveReport();
      console.log(`[${result.status.toUpperCase()}] ${testCase.name} repeat=${repeat}`
        + (result.grade ? ` score=${result.grade.score}/${result.grade.max}` : ''));
      for (const reason of result.grade?.reasons ?? []) console.log(`  ${reason}`);
      if (result.error) console.log(`  ${result.error}`);
    }
  }

  const totals = summarize(results, selectedCases.length * repeats);
  console.log(`\nOverall: ${totals.points}/${totals.maxScored} scored points (${totals.maxPossible} possible), `
    + `${totals.passed}/${totals.scored} full scores.`);
  console.log(`Unscored: fixture=${totals.fixtureUnavailable} judge=${totals.judgeErrors} invocation=${totals.invokeErrors}.`);
  console.log(`Report: ${reportPath}`);
  if (totals.passed !== results.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    process.exitCode = 1;
  });
}
