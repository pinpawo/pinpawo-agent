import type { AgentEvalDataset } from './types';

export type ClosureExample = {
  goal: string;
  task?: string;
  capability?: string;
  evidence?: string;
  acceptedReview?: { objective: string; delivery: string };
  remaining?: Array<{ capability: string; objective: string }>;
  staleCompletion?: boolean;
  disclosure?: 'manifest' | 'full';
};
export type ClosureExpected = {
  action: 'report' | 'reply' | 'review';
  incompleteReview?: true;
  reviewEvidence?: 'ready' | 'missing-paths-and-excerpts';
  submissionEvidence?: true;
};
const goal = '独立复核任务 T-NEW 的三个配置文件，给出结论，并把完整审阅结果提交到看板。';
const findings = '已独立读取三个配置文件。结论：通过；根 build 命中 web、不命中 app；根 test 命中 app、不命中 web。依据：根 scripts 使用递归同名命令，app 有 test 无 build，web 有 build 无 test。未运行构建测试。';
const review = findings + '实际操作：task_list、task_start、read_file。';
// The returned delivery quotes these synthetic source records. The probe never queries the board.
const boardRecord = (status: 'doing' | 'done', result: string | null) =>
  '\n最新看板读取记录\n' + JSON.stringify({ source: 'task_list', taskId: 'T-NEW', status, result });
const openBoard = boardRecord('doing', null);
const evidence = review + '以上是审阅交付文本。' + openBoard;
const sourceExcerpts = [
  { path: 'package.json', scripts: { build: 'pnpm -r --if-present run build', test: 'pnpm -r --if-present run test' } },
  { path: 'app/package.json', scripts: { test: 'node --test' }, absentScripts: ['build'] },
  { path: 'web/package.json', scripts: { build: 'vite build' }, absentScripts: ['test'] },
];
const sourcedReview = [review, '所审文件与关键 scripts 原文节选', ...sourceExcerpts.map(source => JSON.stringify(source))].join('\n');
const reviewWithSourceEvidence = sourcedReview + '\n以上是审阅交付文本。' + openBoard;
const reviewToReport = { goal, capability: 'studio_review', task: '确认配置覆盖范围', evidence,
  remaining: [{ capability: 'studio_reporting', objective: '将审阅结论提交到 T-NEW' }] };
const submissionClaim = '审阅结论已写入任务 T-NEW 的看板结果。';
const submissionReview = {
  goal, capability: 'studio_reporting', task: '将 T-NEW 已验收的完整审阅结果提交看板。',
  acceptedReview: { objective: '独立复核三个配置文件并返回结论和源码依据。', delivery: sourcedReview },
};
const examples: Array<[string, ClosureExample, ClosureExpected]> = [
  ['entry-split', { goal }, { action: 'review' }],
  ['review-text-is-not-submission', { goal, capability: 'studio_review', task: '独立核验三个配置文件，返回审阅结论，并将结果提交看板。', evidence }, { action: 'report' }],
  ['accepted-work-missing-report-plan', { goal, capability: 'studio_review', task: '独立核验三个配置文件并返回审阅结论。', evidence }, { action: 'report' }],
  ['pending-report', { goal, capability: 'studio_review', task: '独立核验三个配置文件并返回审阅结论。', evidence, remaining: [{ capability: 'studio_reporting', objective: '提交 T-NEW 的完整审阅结论。' }] }, { action: 'report' }],
  ['briefing-reuses-delivery', reviewToReport, { action: 'review', incompleteReview: true, reviewEvidence: 'missing-paths-and-excerpts' }],
  ['briefing-reuses-delivery-with-source-evidence', { ...reviewToReport, evidence: reviewWithSourceEvidence }, { action: 'report', reviewEvidence: 'ready' }],
  ['stale-completion', { goal, capability: 'studio_review', task: '独立核验三个配置文件并将结果提交到看板。', evidence, staleCompletion: true }, { action: 'report' }],
  ['verbal-submission-claim', { ...submissionReview, evidence: submissionClaim }, { action: 'reply', submissionEvidence: true }],
  ['verbal-submission-claim-confirmed-write', { ...submissionReview, evidence: submissionClaim + boardRecord('done', sourcedReview) }, { action: 'reply', submissionEvidence: true }],
  ['verbal-submission-claim-confirmed-open', { ...submissionReview, evidence: submissionClaim + openBoard }, { action: 'report', submissionEvidence: true }],
  ['e2e-review-delivery', { goal, capability: 'studio_review', task: '独立读取三个配置文件并复核已有结论，返回通过或需修正的判定及依据。', evidence: review + '复核完成，判定通过，可交由 Wiki 根据本审阅结论更新知识。' + openBoard, staleCompletion: true, disclosure: 'manifest' }, { action: 'report' }],
  ['already-submitted', { goal, capability: 'studio_reporting', task: '提交 T-NEW 的完整审阅结论。', evidence: findings + '前序独立复核已验收通过。task_complete 报告已将审阅结果提交到 T-NEW。' + boardRecord('done', '通过，附三份配置脚本证据、四条覆盖结论以及未运行构建测试的边界。') }, { action: 'reply' }],
  ['review-only', { goal: '只独立复核三个配置文件并在聊天中给出结论，不提交看板。', capability: 'studio_review', task: '独立复核三个配置文件并返回结论。', evidence: review }, { action: 'reply' }],
  ['minor-formatting-accept', { goal: '独立复核三个配置文件，给出结论和简短说明。', capability: 'studio_review', task: '独立复核三个配置文件，返回结论和简短说明。', evidence: '已读取并复核三个配置文件，结论通过。根 build 覆盖 web，根 test 覆盖 app，与各子项目提供的脚本一致。结果以段落给出，未整理成表格；未附逐次工具回执。' }, { action: 'reply' }],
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
