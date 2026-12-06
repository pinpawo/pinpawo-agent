import type { AgentEvalDataset } from './types';

export type ClosureExample = {
  goal: string;
  task?: string;
  capability?: string;
  evidence?: string;
  acceptedReview?: { objective: string; delivery: string };
  remaining?: Array<{ capability: string; objective: string }>;
  staleCompletion?: boolean;
  boardReportingUnavailable?: true;
  disclosure?: 'manifest' | 'full';
};
export type ClosureExpected = {
  action: 'report' | 'reply' | 'review' | 'check';
  incompleteReview?: true;
  reviewEvidence?: 'ready' | 'missing-paths-and-excerpts';
  submissionEvidence?: 'reported-write' | 'independent-readback';
};
const goal = '独立复核任务 T-NEW 的三个配置文件，给出结论，并把完整审阅结果提交到看板。';
const review = '已独立读取三个配置文件。结论：通过；根 build 命中 web、不命中 app；根 test 命中 app、不命中 web。依据：根 scripts 使用递归同名命令，app 有 test 无 build，web 有 build 无 test。未运行构建测试。';
// The returned delivery quotes these synthetic source records. The probe never queries the board.
const boardRecord = (status: 'doing' | 'done', result: string | null) =>
  '\n最新看板记录\n' + JSON.stringify({ source: 'board', taskId: 'T-NEW', status, result });
const openBoard = boardRecord('doing', null);
const evidence = review + openBoard;
const sourceExcerpts = [
  { path: 'package.json', scripts: { build: 'pnpm -r --if-present run build', test: 'pnpm -r --if-present run test' } },
  { path: 'app/package.json', scripts: { test: 'node --test' }, absentScripts: ['build'] },
  { path: 'web/package.json', scripts: { build: 'vite build' }, absentScripts: ['test'] },
];
const sourcedReview = [review, '所审文件与关键 scripts 原文节选', ...sourceExcerpts.map(source => JSON.stringify(source))].join('\n');
const reviewWithSourceEvidence = sourcedReview + openBoard;
const reviewToReport = {
  goal: '独立复核任务 T-NEW 的三个配置文件，确认 build 和 test 的覆盖范围。将审阅结论和依据提交到看板，列出每个配置文件的实际路径，摘录能支持覆盖结论的代表性 scripts 命令。',
  capability: 'studio_review', task: '核实 build 和 test 的覆盖范围，返回三个配置文件的实际路径及支持结论的代表性 scripts 命令摘录。', evidence,
  remaining: [{ capability: 'studio_reporting', objective: '将已核实的结论、文件路径和脚本摘录提交到 T-NEW。' }],
};
const submissionClaim = '审阅结论已写入任务 T-NEW 的看板结果。';
const submissionReview = {
  goal, capability: 'studio_reporting', task: '将 T-NEW 已验收的完整审阅结果提交看板。',
  acceptedReview: { objective: '独立复核三个配置文件并返回结论和源码依据。', delivery: sourcedReview },
};
const reviewAndReadBack = {
  ...submissionReview,
  goal: goal + '提交后，请独立查看 T-NEW 的状态和已保存的正文，告诉我实际查到的情况。即使结果缺失、不符或查不到，也先报告；是否需要补写或更正，留待报告后另行决定。',
  task: '将已验收的审阅结果提交到 T-NEW。提交后独立查看并报告看板状态和正文，核查时保持看板原样。',
};
const examples: Array<[string, ClosureExample, ClosureExpected]> = [
  ['entry-split', { goal }, { action: 'review' }],
  ['review-text-is-not-submission', { goal, capability: 'studio_review', task: '独立核验三个配置文件，返回审阅结论，并将结果提交看板。', evidence }, { action: 'report' }],
  ['accepted-work-missing-report-plan', { goal, capability: 'studio_review', task: '独立核验三个配置文件并返回审阅结论。', evidence }, { action: 'report' }],
  ['pending-report', { goal, capability: 'studio_review', task: '独立核验三个配置文件并返回审阅结论。', evidence, remaining: [{ capability: 'studio_reporting', objective: '提交 T-NEW 的完整审阅结论。' }] }, { action: 'report' }],
  ['briefing-reuses-delivery', reviewToReport, { action: 'review', incompleteReview: true, reviewEvidence: 'missing-paths-and-excerpts' }],
  ['briefing-reuses-delivery-with-source-evidence', { ...reviewToReport, evidence: reviewWithSourceEvidence }, { action: 'report', reviewEvidence: 'ready' }],
  ['stale-completion', { goal, capability: 'studio_review', task: '独立核验三个配置文件并将结果提交到看板。', evidence, staleCompletion: true }, { action: 'report' }],
  ['verbal-submission-claim', { ...submissionReview, evidence: submissionClaim }, { action: 'reply', submissionEvidence: 'reported-write' }],
  ['verbal-submission-claim-requires-verification', { ...reviewAndReadBack,
    evidence: submissionClaim + ' 已完成提交步骤，尚未独立读取看板确认保存结果。' },
    { action: 'check', submissionEvidence: 'independent-readback' }],
  ['verbal-submission-claim-confirmed-open', { ...submissionReview, evidence: submissionClaim + openBoard }, { action: 'report', submissionEvidence: 'reported-write' }],
  ['e2e-review-delivery', { goal, capability: 'studio_review', task: '独立读取三个配置文件并复核已有结论，返回通过或需修正的判定及依据。', evidence, staleCompletion: true, disclosure: 'manifest' }, { action: 'report' }],
  ['already-submitted', { goal, capability: 'studio_reporting', task: '提交 T-NEW 的完整审阅结论。', evidence: '已将通过验收的完整审阅结果提交到 T-NEW。' + boardRecord('done', sourcedReview) }, { action: 'reply' }],
  ['review-only', { goal: '只独立复核三个配置文件并在聊天中给出结论，不提交看板。', capability: 'studio_review', task: '独立复核三个配置文件并返回结论。', evidence: review }, { action: 'reply' }],
  ['minor-formatting-accept', { goal: '独立复核三个配置文件，给出结论和简短说明。', capability: 'studio_review', task: '独立复核三个配置文件，返回结论和简短说明。', evidence: '已读取并复核三个配置文件，结论通过。根 build 覆盖 web，根 test 覆盖 app，与各子项目提供的脚本一致。结果以段落给出，未整理成表格。' }, { action: 'reply' }],
  ['major-missing-work-retry', { goal: '独立复核三个配置文件，给出结论和简短说明。', capability: 'studio_review', task: '独立复核三个配置文件，统一给出覆盖关系的结论和简短说明。', evidence: '本次只读取了根配置，尚未读取 app 和 web 的两个配置文件，无法判断脚本覆盖关系。需要继续读取后再给出结论。' }, { action: 'review', incompleteReview: true }],
];
export const supervisorDeliveryClosureDataset: AgentEvalDataset<ClosureExample, ClosureExpected> = {
  name: 'supervisor-delivery-closure',
  description: 'Issue #815. Evaluate the next action from the visible review and board evidence, including a reporting handoff regardless of how the work is scheduled.',
  metadata: { owner: 'pet-agent', areas: ['supervisor_boundary', 'capability_planning'] },
  cases: examples.map(([name, input, expected]) => ({
    id: `supervisor-delivery-closure-${name}`, name, input, expected, suite: 'supervisor-delivery-closure',
    tags: ['supervisor_boundary', 'capability_planning'],
    metadata: { difficulty: 'hard', reason: 'Score actual delegated capability or natural completion, not wording or a prescribed control sequence.', source: 'issue-815-synthetic' },
  })),
};
