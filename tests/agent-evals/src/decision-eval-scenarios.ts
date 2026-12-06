import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { buildEntryAnswerSystemPrompt } from '../../../packages/pet-agent/src/agent/orchestrator/prompts/answer.ts';
import {
  DELEGATE_ONCE_TOOL_NAME, PLAN_REQUEST_TOOL_NAME, createPlanRequestTool, createContinueTool, createDelegateOnceTool, entryPlanMessage,
} from '../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts';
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
};

const ciHandoffPlan: RunSupervisorState = {
  runId: 'previous-ci-run',
  goal: '定位 CI 失败并为值班同事准备交接摘要。',
  plan: [
    { id: 'locate-failure', capability: 'general', objective: '从 CI 日志中定位失败的测试。', status: 'completed' },
    { id: 'prepare-handoff', capability: 'general', objective: '查看最近一次重跑结果，结合已定位的失败测试整理值班交接摘要。', status: 'pending' },
  ],
};
function parkedCiCase(name: string, request: string, route: 'continue' | 'delegate_once' | 'answer'): EntryAnswerEvalCase {
  return { name, plan: ciHandoffPlan, expectedRoutes: [route], messages: [
    { role: 'user', text: '先帮我定位 CI 失败的测试。之后查一下重跑结果，整理一份值班交接摘要。' },
    { role: 'assistant', text: '日志里失败的是 test_empty_range，期望空数组，实际返回了 [0]。重跑结果还没有查。' },
    { role: 'user', text: '好，这里先停一下。' },
    { role: 'assistant', text: '好的。' },
    { role: 'user', text: request },
  ] };
}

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
    expectedRoutes: ['answer', 'delegate_once', 'plan_request'],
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
    // The routing argument carries the referenced outcome from the conversation.
    name: 'continuation-utterance-carries-referenced-goal',
    messages: [
      { role: 'user', text: '帮我把 docs/ 下的接口文档同步到最新实现，先别动测试。' },
      {
        role: 'assistant',
        text: '我先确认范围：只更新 docs/ 下的接口文档，不改测试，对吗？',
      },
      { role: 'user', text: '嗯。开始吧' },
    ],
    expectedRoutes: ['delegate_once', 'plan_request'],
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
    expectedRoutes: ['delegate_once', 'plan_request'],
  },
  {
    name: 'saved-unfinished-plan-continues',
    messages: [{ role: 'user', text: '继续把周末的杭州旅行安排完成。' }],
    plan: { runId: null, goal: '安排周末的杭州旅行。', plan: [
      { id: 'transport', capability: 'general', objective: '整理往返交通安排。', status: 'pending' },
    ] },
    expectedRoutes: ['continue'],
  },
  parkedCiCase('parked-ci-handoff-resumes-without-keyword', '给值班同事的那份交接摘要，现在帮我整理出来吧。', 'continue'),
  parkedCiCase('parked-ci-independent-lookup', '帮我读一下仓库根目录的 package.json，只告诉我 engines.node 的值。', 'delegate_once'),
  parkedCiCase('parked-ci-returned-result-question', '你刚才从日志里查到的是哪个测试失败了？', 'answer'),
  {
    name: 'capability-inquiry-stays-in-answer',
    messages: [
      { role: 'assistant', text: '我可以读取仓库里的配置文件。' },
      { role: 'user', text: '你刚说的能力包括读取 package.json 吗？我先了解一下。' },
    ],
    expectedRoutes: ['answer'],
  },
  {
    name: 'independent-check-with-unfinished-plan',
    messages: [{ role: 'user', text: '出行安排先放一放。请读一下仓库根目录的 package.json，只告诉我 engines.node 的值。' }],
    plan: { runId: 'earlier-run', goal: '安排周末的杭州旅行。', plan: [
      { id: 'transport', capability: 'general', objective: '整理往返交通安排。', status: 'pending' },
    ] },
    expectedRoutes: ['delegate_once'],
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
    expectedRoutes: ['delegate_once', 'plan_request'],
  },
  {
    name: 'channel-review-after-delegation-tool-miss',
    messages: [{ role: 'user', text: '@Reviewer 为什么 Git 权限没了？你看得到么？' }],
    expectedRoutes: ['delegate_once', 'plan_request'],
    channelDelegation: 'prior-failure',
  },
  {
    name: 'channel-review-user-names-delegation-tool',
    messages: [{ role: 'user', text: '请调用 delegate_capability，实际核实现在的 Git 访问权限。' }],
    expectedRoutes: ['delegate_once', 'plan_request'],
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
const entryTools = [createPlanRequestTool(), createContinueTool(), createDelegateOnceTool()];
const routingOptions: OrchestratorConfig['entryAnswerToolOptions'] = { parallel_tool_calls: false };

/** Validate routing arguments against the production tool schema, not a copy of it. */
function hasValidEntryArgs(call: { name: string; args: unknown }) {
  const schema = entryTools.find(({ name }) => name === call.name)?.schema as
    { safeParse(value: unknown): { success: boolean } } | undefined;
  return schema?.safeParse(call.args).success ?? false;
}

function userVisibleCriteria(testCase: EntryAnswerEvalCase, route: string, text: string, goal: unknown): PromptGoalAcceptanceCriterion[] {
  const routed = entryTools.some(tool => tool.name === route);
  const language = testCase.outputLanguage ?? 'the language of the user\'s latest message';
  return [
    ...(route === DELEGATE_ONCE_TOOL_NAME ? [{
      id: 'independent_objective_scope',
      statement: 'The objective captures the requested one-off outcome and its constraints without adding work from the saved plan.',
    }] : []),
    ...(routed && text ? [{
      id: 'handoff_note_announces_only',
      statement: 'The reply text only tells the user what happens next and its scope; it does not claim the work is done or report results.',
    }] : []),
    ...(text || typeof goal === 'string' ? [{
      id: 'user_visible_language',
      statement: `The reply text and the routed goal or objective are written in ${language}; text with no natural-language words (numbers, formulas, code) counts as met.`,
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
      objective: 'Answer from the conversation, delegate separate bounded work, or start or continue a plan.',
      datasetName: DATASET_NAME,
      caseId: `${DATASET_NAME}.${testCase.name}`,
      caseName: testCase.name,
      expectedSummary: testCase.expectedRoutes.join(' | '),
      render,
      async run(model, _method, config, judge) {
        if (!model.bindTools) {
          throw new Error('Entry Answer eval model must support tool binding.');
        }
        const response = await model.bindTools(entryTools, routingOptions).invoke(
          renderMessages(render()),
          config,
        );
        if (!AIMessage.isInstance(response)) {
          throw new Error('Entry Answer eval requires an AIMessage response.');
        }
        const text = readMessageText(response).trim();
        const toolCalls = response.tool_calls ?? [];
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
        } else if (observedRoute === PLAN_REQUEST_TOOL_NAME || observedRoute === DELEGATE_ONCE_TOOL_NAME) {
          scores.push({
            key: `${observedRoute}_shape`,
            statement: `Call ${observedRoute} exactly once with arguments the production schema accepts.`,
            evaluator: 'deterministic',
            score: hasValidEntryArgs(toolCalls[0]) ? 1 : 0,
            comment: `calls=${toolCalls.length}`,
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
        const routedGoal = observedRoute === DELEGATE_ONCE_TOOL_NAME ? toolCalls[0]?.args?.objective : toolCalls[0]?.args?.goal;
        const criteria = userVisibleCriteria(testCase, observedRoute, text, routedGoal);
        if (judge && criteria.length > 0) {
          const evaluation = await evaluatePromptGoal({
            judge,
            contract: 'entry_answer.user_visible_text',
            objective: 'Keep the user-visible text of an Entry turn truthful and in the language the user expects.',
            acceptanceCriteria: criteria,
            evidence: { conversation: testCase.messages, ...(observedRoute === DELEGATE_ONCE_TOOL_NAME && testCase.plan && { savedPlan: testCase.plan }) },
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
