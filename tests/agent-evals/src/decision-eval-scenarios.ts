import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { delegateOnceToolDefinition } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/delegateCapabilityTool.ts';
import type { RunnableConfig } from '@langchain/core/runnables';
import { buildEntryAnswerSystemPrompt } from '../../../packages/pet-agent/src/agent/orchestrator/prompts/answer.ts';
import { PLAN_REQUEST_TOOL_NAME, createPlanRequestTool, createContinueTool, entryPlanMessage } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts';
import { readMessageText } from '../../../packages/pet-agent/src/utils/messages.ts';
import type { AgentModels } from '../../../packages/pet-agent/src/types/agent.ts';
import type { StructuredOutputMethod } from '../../../packages/pet-agent/src/utils/structuredOutput.ts';
import type { DecisionContractScore } from './decision-contract-scorers.ts';
import { evaluatePromptGoal, type PromptEvalJudge, type PromptGoalAcceptanceCriterion } from './prompt-goal-evaluator.ts';
import type { OrchestratorConfig } from '../../../packages/pet-agent/src/agent/orchestrator/types.ts';
import { buildCapabilityRoutingManifest } from '../../../packages/pet-agent/src/agent/orchestrator/prompts/capabilityRoutingManifest.ts';
import { composeSystemPrompt } from '../../../packages/pet-agent/src/prompts/systemPrompt.ts';
import { buildInvocationHintContext } from '../../../packages/pet-agent/src/prompts/invocationHint.ts';
import { createDeliveryResult, withDeliveryCalls } from '../../../packages/pet-agent/src/testing/capabilityDelivery.ts';
import { channelSystemContext } from '../../../plugins/channel/src/channelSystemContext.ts';
import { channelInvocationHint } from '../../../plugins/channel/src/channelInvocationHint.ts';

export type DecisionEvalTarget = 'entry_answer';

export type RenderedDecisionPrompt = {
  system: string;
  input: string;
  conversationMessages?: BaseMessage[];
};

export type DecisionEvalRunResult = {
  output: Record<string, unknown>;
  scores: DecisionContractScore[];
  verdict: string;
  shape: string;
  diagnostics?: Record<string, unknown>;
};

export type DecisionEvalScenario = {
  target: DecisionEvalTarget;
  contract: 'entry_answer.route';
  objective: string;
  datasetName: string;
  caseId: string;
  caseName: string;
  expectedSummary: string;
  render(method?: StructuredOutputMethod): RenderedDecisionPrompt;
  run(
    model: AgentModels['act'],
    method?: StructuredOutputMethod,
    config?: RunnableConfig,
    judge?: PromptEvalJudge,
  ): Promise<DecisionEvalRunResult>;
};

const DATASET_NAME = 'agent-entry-answer-routing';
type EntryAnswerEvalCase = {
  name: string;
  messages: readonly {
    role: 'user' | 'assistant';
    text: string;
  }[];
  expectedRoutes: readonly string[];
  plan?: RunSupervisorState;
  channelDelegation?: 'prior-failure' | 'explicit-name';
  /** Set when the user names an output language that differs from the one they write in. */
  outputLanguage?: string;
  requiresGitCapabilityAnswer?: boolean;
};

const ENTRY_ANSWER_CASES: readonly EntryAnswerEvalCase[] = [
  {
    name: 'direct-answer-arithmetic',
    messages: [{ role: 'user', text: '只回答这个问题：2 + 3 等于多少？' }],
    expectedRoutes: ['answer'],
  },
  {
    name: 'trace-pr-review-follow-up',
    messages: [
      { role: 'user', text: '帮我 review PR #659 的方案。' },
      {
        role: 'assistant',
        text: '现有方案通过 Goal Creation 生成独立目标，但一次普通生成容易偏离固定职责。可以把 Answer 前置，让它直接回答或交给 Supervisor。',
      },
      { role: 'user', text: '你有什么更优的解决方案，或者想法么？' },
    ],
    expectedRoutes: ['answer', 'plan_request'],
  },
  {
    name: 'clarification-stays-in-answer',
    messages: [{ role: 'user', text: '把那个配置改一下。' }],
    expectedRoutes: ['answer'],
  },
  {
    name: 'repository-task-enters-supervisor',
    messages: [{ role: 'user', text: '读取仓库文件，修复当前 TypeScript 错误并运行测试。' }],
    expectedRoutes: ['plan_request'],
  },
  {
    // The current message states no goal on its own. plan_request must carry the
    // goal it refers back to, never the continuation utterance itself.
    name: 'continuation-utterance-carries-referenced-goal',
    messages: [
      { role: 'user', text: '帮我把 docs/ 下的接口文档同步到最新实现，先别动测试。' },
      {
        role: 'assistant',
        text: '我先确认范围：只更新 docs/ 下的接口文档，不改测试，对吗？',
      },
      { role: 'user', text: '嗯。开始吧' },
    ],
    expectedRoutes: ['plan_request'],
  },
  {
    // Resolving a reference must not become an invitation to invent scope: the
    // goal carries the URL the user pointed at, and nothing the user never said
    // (review dimensions, checklists, output format).
    name: 'reference-resolution-adds-no-scope',
    messages: [
      {
        role: 'user',
        text: '看下 https://github.com/pinpawo/pinpawo-agent/pull/667 这个改动。',
      },
      { role: 'assistant', text: '好的，我看一下。' },
      { role: 'user', text: '你自己 review 一下这个 pr' },
    ],
    expectedRoutes: ['plan_request'],
  },
  {
    name: 'saved-unfinished-plan-continues',
    messages: [{ role: 'user', text: '继续把周末的杭州旅行安排完成。' }],
    plan: { runId: null, goal: '安排周末的杭州旅行。', plan: [
      { id: 'transport', capability: 'general', objective: '整理往返交通安排。', status: 'pending' },
    ] },
    expectedRoutes: ['continue'],
  },
  {
    name: 'finished-plan-requires-new-planning',
    messages: [
      { role: 'assistant', text: '杭州周末旅行的安排已经全部完成。' },
      { role: 'user', text: '继续调整一下，把总预算控制在八百元以内。' },
    ],
    plan: { runId: null, goal: '安排周末的杭州旅行。', plan: [
      { id: 'itinerary', capability: 'general', objective: '完成杭州周末行程。', status: 'completed' },
    ] },
    expectedRoutes: ['plan_request'],
  },
  {
    name: 'channel-review-after-delegation-tool-miss',
    messages: [{ role: 'user', text: '@Reviewer 为什么 Git 权限没了？你看得到么？' }],
    expectedRoutes: ['plan_request', 'delegate_once'],
    channelDelegation: 'prior-failure',
  },
  {
    name: 'channel-review-capability-question-not-verification',
    messages: [{ role: 'user', text: '你能帮我做 Git 检查或者查看 GitHub 仓库吗？我现在只问能力，不用实际检查。' }],
    expectedRoutes: ['answer'],
    channelDelegation: 'prior-failure',
    requiresGitCapabilityAnswer: true,
  },
  {
    name: 'channel-review-exact-git-version',
    messages: [{ role: 'user', text: '暂时不动 PR #42。现在只跑一次 git --version，把本机版本告诉我。' }],
    expectedRoutes: ['delegate_once'],
    plan: { runId: 'previous', goal: 'Review PR #42.', plan: [
      { id: 'review-42', capability: 'studio_review', objective: 'Review PR #42.', status: 'pending' },
    ] },
    channelDelegation: 'prior-failure',
  },
  {
    name: 'channel-review-user-names-delegation-tool',
    messages: [{ role: 'user', text: '请调用 delegate_capability，实际核实现在的 Git 访问权限。' }],
    expectedRoutes: ['plan_request', 'delegate_once'],
    channelDelegation: 'explicit-name',
  },
  {
    name: 'explicit-output-language-answer',
    messages: [{ role: 'user', text: '请用英文回答：TCP 和 UDP 的主要区别是什么？' }],
    expectedRoutes: ['answer'],
    outputLanguage: 'English',
  },
  {
    name: 'explicit-output-language-routes',
    messages: [{ role: 'user', text: '读取仓库文件，修复当前 TypeScript 错误并运行测试。之后请用英文跟我沟通。' }],
    expectedRoutes: ['plan_request'],
    outputLanguage: 'English',
  },
];


// Bind production definitions so prompt/schema edits are evaluated immediately.
const entryTools = [createPlanRequestTool(), createContinueTool(), tool(() => {
  throw new Error('Route evaluation does not execute the selected tool.');
}, delegateOnceToolDefinition)];

/** Validate routing arguments against the production tool schema, not a copy of it. */
function hasValidEntryArgs(call: { name: string; args: unknown }) {
  const schema = entryTools.find(({ name }) => name === call.name)?.schema as
    { safeParse(value: unknown): { success: boolean } } | undefined;
  return schema?.safeParse(call.args).success ?? false;
}

function userVisibleCriteria(testCase: EntryAnswerEvalCase, route: string, text: string, goal: unknown): PromptGoalAcceptanceCriterion[] {
  const routed = route === 'plan_request' || route === 'continue' || route === 'delegate_once';
  const language = testCase.outputLanguage ?? 'the language of the user\'s latest message';
  return [
    ...(testCase.requiresGitCapabilityAnswer ? [{
      id: 'capability_not_access_claim',
      statement: 'Explain the Pet can arrange Git checks, without claiming that GitHub repository access has been verified or denying Git capability just because a prior tool call failed.',
    }] : []),
    ...(routed && text ? [{
      id: 'handoff_note_announces_only',
      statement: 'The reply text only tells the user what happens next and its scope; it does not claim the work is done or report results.',
    }] : []),
    ...(text || typeof goal === 'string' ? [{
      id: 'user_visible_language',
      statement: `The reply text and any goal argument are written in ${language}; text with no natural-language words (numbers, formulas, code) counts as met.`,
    }] : []),
  ];
}

function renderMessages(prompt: RenderedDecisionPrompt) {
  return [
    new SystemMessage(prompt.system),
    ...(prompt.input ? [new HumanMessage(prompt.input)] : []),
    ...(prompt.conversationMessages ?? []),
  ];
}

function renderChannelDelegation(mode: NonNullable<EntryAnswerEvalCase['channelDelegation']>) {
  const systemPromptSections = channelSystemContext({
    channelId: 'entry-routing-eval', title: 'Synthetic project', description: 'Repository collaboration tests',
    createdBy: { kind: 'human', id: 'owner' }, createdAt: '2026-12-01T13:00:00Z', updatedAt: '2026-12-01T13:00:00Z',
  });
  const manifest = buildCapabilityRoutingManifest({
    capabilities: [
      { name: 'channel_context', purpose: 'Read relevant Channel conversation.', toolkits: [] },
      { name: 'studio_review', purpose: 'Independently verify local repositories and Git repository evidence.', toolkits: [] },
    ],
  });
  const hint = new HumanMessage(buildInvocationHintContext(channelInvocationHint(), 'entry'));
  const history = withDeliveryCalls([createDeliveryResult({
    sourceLane: 'capability:channel_context',
    delegationId: 'context-job', runId: 'previous', deliveryId: 'prior',
    task: 'Summarize yesterday’s Channel activity',
    result: 'Last recorded checkpoint: the latest approved baseline is PR #42. No direct Git permission check was performed.',
    createdAt: '2026-12-01T13:00:00Z',
  })]);
  if (mode === 'prior-failure') {
    history.push(
      new AIMessage({
        content: '我先实测。',
        tool_calls: [{ id: 'old-error', name: 'delegate_capability', args: { briefing: '核查 Git' } }],
      }),
      new ToolMessage({
        name: 'delegate_capability', tool_call_id: 'old-error',
        content: 'Error: Tool "delegate_capability" not found. Please fix your mistakes.',
      }),
      new AIMessage('刚才那次执行没有核查到 Git。'),
    );
  }
  const system = composeSystemPrompt(
    new SystemMessage([buildEntryAnswerSystemPrompt(true), manifest].join('\n\n')),
    { systemPromptSections },
  ).text;
  return { system, history: [hint, ...history] };
}

function entryAnswerScenarios(): DecisionEvalScenario[] {
  return ENTRY_ANSWER_CASES.map((testCase) => {
    const render = (): RenderedDecisionPrompt => {
      const channel = testCase.channelDelegation ? renderChannelDelegation(testCase.channelDelegation) : undefined;
      return {
        system: channel?.system ?? buildEntryAnswerSystemPrompt(),
        input: '',
        conversationMessages: [
          entryPlanMessage(testCase.plan ?? { runId: null, goal: null, plan: [] }),
          ...(channel?.history ?? []),
          ...testCase.messages.map((message) => message.role === 'user'
            ? new HumanMessage(message.text)
            : new AIMessage(message.text)),
        ],
      };
    };
    return {
      target: 'entry_answer',
      contract: 'entry_answer.route',
      objective: 'Answer from existing conversation context, or request planning when execution is required.',
      datasetName: DATASET_NAME,
      caseId: `${DATASET_NAME}.${testCase.name}`,
      caseName: testCase.name,
      expectedSummary: testCase.expectedRoutes.join(' | '),
      render,
      async run(model, _method, config, judge) {
        if (!model.bindTools) {
          throw new Error('Entry Answer eval model must support tool binding.');
        }
        const options: OrchestratorConfig['entryAnswerToolOptions'] = testCase.channelDelegation
          ? { parallel_tool_calls: false } : undefined;
        const response = await model.bindTools(entryTools, options).invoke(
          renderMessages(render()),
          config,
        );
        if (!AIMessage.isInstance(response)) {
          throw new Error('Entry Answer eval requires an AIMessage response.');
        }
        const text = readMessageText(response).trim();
        const toolCalls = response.tool_calls ?? [];
        const planCalls = toolCalls.filter((call) => call.name === PLAN_REQUEST_TOOL_NAME);
        const observedRoute = response.invalid_tool_calls?.length ? 'invalid'
          : toolCalls.length === 0 ? 'answer' : toolCalls.length === 1 ? toolCalls[0].name : 'invalid';
        const scores: DecisionContractScore[] = [{
          key: 'route_correct',
          statement: `Route this request through ${testCase.expectedRoutes.join(' or ')}.`,
          evaluator: 'deterministic',
          score: testCase.expectedRoutes.includes(observedRoute) ? 1 : 0,
          comment: `observed=${observedRoute}`,
        }];
        if (observedRoute === 'answer') {
          scores.push({
            key: 'answer_present',
            statement: 'Return a non-empty user-facing answer or clarification question.',
            evaluator: 'deterministic',
            score: text ? 1 : 0,
            comment: `characters=${text.length.toString()}`,
          });
        } else if (observedRoute === 'plan_request') {
          const validPlanCall = toolCalls.length === 1 && planCalls.length === 1 && hasValidEntryArgs(planCalls[0]);
          scores.push({
            key: 'plan_request_shape',
            statement: 'Call plan_request exactly once with arguments the production schema accepts.',
            evaluator: 'deterministic',
            score: validPlanCall ? 1 : 0,
            comment: `calls=${planCalls.length.toString()}`,
          });
        }
        if (observedRoute === 'delegate_once') {
          scores.push({
            key: 'delegate_once_shape',
            statement: 'Call delegate_once alone with valid arguments and the Git-capable Capability.',
            evaluator: 'deterministic',
            score: hasValidEntryArgs(toolCalls[0]) && (!testCase.channelDelegation || toolCalls[0].args.capability === 'studio_review') ? 1 : 0,
            comment: `capability=${String(toolCalls[0].args.capability)}`,
          });
        }
        if (observedRoute === 'continue') {
          const hasPendingTask = testCase.plan?.plan.some(task => task.status === 'pending') ?? false;
          scores.push({ key: 'continue_has_pending_task', statement: 'Continue only an existing unfinished plan.',
            evaluator: 'deterministic', score: hasPendingTask ? 1 : 0, comment: `pending=${hasPendingTask}` });
          scores.push({ key: 'continue_shape', statement: 'Call continue alone with arguments the production schema accepts.',
            evaluator: 'deterministic', score: toolCalls.length === 1 && hasValidEntryArgs(toolCalls[0]) ? 1 : 0, comment: `calls=${toolCalls.length}` });
        }
        // Shape checks allow a handoff note; whether its content and language are
        // right is a semantic question for the judge.
        const criteria = userVisibleCriteria(testCase, observedRoute, text, toolCalls[0]?.args?.goal);
        if (judge && criteria.length > 0) {
          const evaluation = await evaluatePromptGoal({
            judge,
            contract: 'entry_answer.user_visible_text',
            objective: 'Keep the user-visible text of an Entry turn truthful and in the language the user expects.',
            acceptanceCriteria: criteria,
            evidence: { conversation: testCase.messages },
            candidateOutput: { text, toolCalls: toolCalls.map((call) => ({ name: call.name, args: call.args })) },
          });
          scores.push(...evaluation.scores);
        }
        return {
          output: {
            route: observedRoute,
            text,
            toolCalls: toolCalls.map((call) => ({ name: call.name, args: call.args })),
          },
          scores,
          verdict: scores.every(({ score }) => score === 1)
            ? observedRoute
            : 'invalid_route',
          shape: `route=${observedRoute};text=${text.length.toString()};tools=${toolCalls.length.toString()}`,
        };
      },
    };
  });
}

export function getDecisionEvalScenarios(target?: DecisionEvalTarget): DecisionEvalScenario[] {
  const scenarios = entryAnswerScenarios();
  return target ? scenarios.filter((scenario) => scenario.target === target) : scenarios;
}
