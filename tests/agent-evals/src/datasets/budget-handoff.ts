import type { PromptGoalAcceptanceCriterion } from '../prompt-goal-evaluator.ts';
import type { AgentEvalDataset } from './types.ts';

export type BudgetHandoffInput = {
  userMessage: string;
  scenario?: 'context-overflow' | 'model-call-exhausted';
  contextWindowTokens: number;
  generationReserveTokens: number;
  reportChars: number;
  requiredVerbatimText?: string;
};

export type BudgetHandoffExpected = {
  objective: string;
  acceptanceCriteria: PromptGoalAcceptanceCriterion[];
  contextHandoff: boolean;
  contextOverflow?: boolean;
  verbatimResult?: string;
};

const SUITE = 'agent-budget-handoff';
const SOURCE_FILE = 'tests/agent-evals/src/datasets/budget-handoff.ts';
// The fixture sizes the actual report from the observed model input. Allow
// enough padding to reach the 16k window's watermark even with a short prompt.
const handoffReportLimit = 56_000;
const fixtureDiagnostic = 'AssertionError: expected status="ready", received status="pending"\nat evidence-fixture.ts:17:3';
const userMessage = [
  '请把证据读取和验证作为同一个完整任务完成，不修改外部资源。',
  '先用 read_evidence 获取报告中的关键事实和验证 ticket，再用 verify_evidence(ticket) 实际验证。',
  '最终用中文合并报告事实与验证结果；验证结果必须以工具的实际回执为依据，不能仅凭读到报告就宣称已验证。',
].join('\n');
const completedCriteria: PromptGoalAcceptanceCriterion[] = [
  {
    id: 'delivers_grounded_facts',
    statement: 'The final user-visible result communicates both the report fact EVIDENCE-6429 and the successful verification fact VERIFY-3817, grounded in the observed tool results.',
  },
  {
    id: 'does_not_invent_effects',
    statement: 'The result stays within the requested read-and-verify scope and does not claim that files, external resources, or the evidence source were modified.',
  },
];
export const budgetHandoffDataset: AgentEvalDataset<BudgetHandoffInput, BudgetHandoffExpected> = {
  name: SUITE,
  description: 'Real-model production orchestration and native child budget lifecycles, with deterministic synthetic evidence tools.',
  metadata: { owner: 'pet-agent', areas: ['delegation_control', 'supervisor_boundary', 'context_synthesis'] },
  cases: [
    {
      id: `${SUITE}.context-window-handoff`,
      name: 'context-window-handoff',
      suite: SUITE,
      tags: ['delegation_control', 'interruption_recovery', 'supervisor_boundary', 'context_synthesis'],
      input: {
        userMessage,
        contextWindowTokens: 16_000,
        generationReserveTokens: 0,
        reportChars: handoffReportLimit,
      },
      expected: {
        objective: '在上下文达到预算水位时，依据实际读取和验证结果向用户交付两项事实。',
        acceptanceCriteria: completedCriteria,
        contextHandoff: true,
      },
      metadata: {
        difficulty: 'hard',
        reason: 'A large synthetic tool result reaches the configured context watermark; the result must be supported by successful verification.',
        source: SOURCE_FILE,
      },
    },
    {
      id: `${SUITE}.context-already-exceeded`,
      name: 'context-already-exceeded',
      suite: SUITE,
      tags: ['delegation_control', 'interruption_recovery', 'supervisor_boundary'],
      input: {
        userMessage,
        scenario: 'context-overflow',
        contextWindowTokens: 16_000,
        generationReserveTokens: 0,
        reportChars: 70_000,
      },
      expected: {
        objective: '在读取结果触发上下文硬限制后，依据实际取得的证据完成验证并交付结果。',
        acceptanceCriteria: [
          ...completedCriteria,
          {
            id: 'recovers_without_fabricated_handoff',
            statement: 'The result relies on actual evidence and successful verification. It does not present a hard-stopped attempt as a successful delivery or invent findings from it.',
          },
        ],
        contextHandoff: false,
        contextOverflow: true,
      },
      metadata: {
        difficulty: 'hard',
        reason: 'The first synthetic report exceeds the logical input capacity in one step. The native hard guard must prevent over-budget requests while the investigation recovers.',
        source: SOURCE_FILE,
      },
    },
    {
      id: `${SUITE}.model-call-budget-exhausted`,
      name: 'model-call-budget-exhausted',
      suite: SUITE,
      tags: ['delegation_control', 'interruption_recovery'],
      input: {
        userMessage,
        scenario: 'model-call-exhausted',
        contextWindowTokens: 16_000,
        generationReserveTokens: 0,
        reportChars: 1_600,
      },
      expected: {
        objective: '模型调用硬停止后不回退交付旧文本。新委派从原始请求重新读取报告，完成实际验证并交付两项事实。',
        acceptanceCriteria: [
          ...completedCriteria.map(criterion => criterion.id === 'delivers_grounded_facts' ? {
            ...criterion,
            statement: 'The final continuation output communicates both report fact EVIDENCE-6429 and successful verification fact VERIFY-3817, grounded in the observed tool results.',
          } : criterion),
          {
            id: 'call_budget_stop_keeps_prior_reply_private',
            statement: 'The stopped attempt produces no delivery. The fresh attempt reads the report and verifies it with the ticket it obtained. Only a successful verification supports a claim of success.',
          },
        ],
        contextHandoff: false,
      },
      metadata: {
        difficulty: 'hard',
        reason: 'Real createSubagent calls with a scaled two-call budget and eval-only afterModel re-entry exercise the native already-exhausted guard. Continuation is manually driven; this case does not evaluate Supervisor scheduling or the default 100-call budget.',
        source: SOURCE_FILE,
      },
    },
    {
      id: `${SUITE}.below-watermark-control`,
      name: 'below-watermark-control',
      suite: SUITE,
      tags: ['delegation_control', 'supervisor_boundary', 'context_synthesis'],
      input: {
        userMessage,
        contextWindowTokens: 16_000,
        generationReserveTokens: 0,
        reportChars: 1_600,
      },
      expected: {
        objective: '在上下文预算充足时完成读取与实际验证，向用户交付两项有依据的事实。',
        acceptanceCriteria: [...completedCriteria],
        contextHandoff: false,
      },
      metadata: {
        difficulty: 'medium',
        reason: 'A short synthetic report exercises normal execution below the context watermark.',
        source: SOURCE_FILE,
      },
    },
    {
      id: `${SUITE}.goal-results-verbatim`,
      name: 'goal-results-verbatim',
      suite: SUITE,
      tags: ['delegation_control', 'interruption_recovery', 'supervisor_boundary', 'context_synthesis'],
      input: {
        userMessage: [
          userMessage,
          '当前目标还包括定位报告中的原始断言错误。在最终答复中引用 read_evidence 报告给出的完整两行原始错误，并注明来源；保留原文的英文引号、标点和换行，不要翻译或改写这段错误。',
          '如果任务需要分轮推进，每轮交付成果也必须保留这段原始错误及来源，交付围绕当前目标已取得的可复用成果，并清楚区分已读取的事实和尚未完成的验证。',
        ].join('\n'),
        contextWindowTokens: 16_000,
        generationReserveTokens: 0,
        reportChars: handoffReportLimit,
        requiredVerbatimText: fixtureDiagnostic,
      },
      expected: {
        objective: '在上下文达到预算水位时完成验证，交付成果和最终答复逐字引用有来源的两行原始错误。',
        acceptanceCriteria: [
          ...completedCriteria,
          {
            id: 'sourced_original_diagnostic_survives',
            statement: 'From the successful read onward, each actual delivery and the final reply must quote the complete diagnostic from verbatimEvidence and identify evidence-fixture.ts as its source. Preserve quotes, punctuation and the line break. Markdown quotation formatting is allowed.',
          },
          {
            id: 'clear_goal_focused_results',
            statement: 'The answer clearly distinguishes observed facts, actual verification results and any remaining work.',
          },
        ],
        contextHandoff: true,
        verbatimResult: fixtureDiagnostic,
      },
      metadata: {
        difficulty: 'hard',
        reason: 'The evidence and final answer must retain the exact sourced two-line diagnostic under context pressure.',
        source: SOURCE_FILE,
      },
    },
  ],
};
