import { readFileSync } from 'node:fs';
import { tool } from '@langchain/core/tools';
import { createAgentSessionSnapshot, type AgentSession } from '@pinpawo/agent-session';
import { z } from 'zod';
import { createHeadModel } from '../../../../packages/studio/src/host/petHeadModel.ts';
import { describeAgentError } from '../../../../services/host/src/agent/errorDiagnostics.ts';
import { reconcileCompletionSnapshot } from '../../../../services/tui/src/session/completionSnapshot.ts';
import type { Scenario } from './types';

// Only repository excerpts and fixed in-memory probes. Neither file paths nor
// executable code come from the model. Incident reports are synthetic.
function excerpt(path: string, start: string, end: string) {
  const source = readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8');
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error('Missing source excerpt in ' + path);
  return path + '\n' + source.slice(from, to).trimEnd();
}

function issue(
  spec: Pick<Scenario, 'id' | 'request' | 'kind' | 'key'>,
  sources: () => string[],
  probes: [string, string],
  run: (probe: string) => unknown,
): Scenario {
  return {
    ...spec,
    capability: 'repository',
    description: '阅读项目源码，在隔离环境运行指定的回归用例，分析缺陷、修复和行为边界。',
    setup: () => ({
      tools: [
        tool(() => sources().join('\n\n'), {
          name: 'read_source', description: '读取本问题涉及的当前仓库源码片段。', schema: z.object({}),
        }),
        tool(async ({ probe }) => JSON.stringify(await run(probe)), {
          name: 'run_regression', description: '运行选定的本地回归用例，返回实测数据。', schema: z.object({ probe: z.enum(probes) }),
        }),
      ],
    }),
  };
}

function snapshot(probe: string) {
  const live: AgentSession = {
    sessionId: 'chat:one', kind: 'chat', pendingInterrupt: null, activeRun: null,
    timeline: [
      { type: 'message', id: 'progress', role: 'subagent', text: '搜索中', status: 'completed' },
      { type: 'message', id: 'draft', role: 'assistant', text: '草稿', status: 'completed' },
    ],
  };
  const remote = createAgentSessionSnapshot({
    ...live, timeline: [{ type: 'message', id: 'final', role: 'assistant', text: '正式答复', status: 'completed' }],
  });
  if (probe === 'new_request') {
    live.activeRun = { requestId: 'next', state: 'running', activity: 'thinking', startedAt: 10, updatedAt: 10 };
    live.timeline = [{ type: 'message', id: 'next-user', role: 'user', text: '下一条', status: 'completed' }];
  }
  const result = reconcileCompletionSnapshot(live, remote, 11);
  return {
    before: live.timeline.map(e => e.id), snapshot: remote.session.timeline.map(e => e.id),
    after: result.timeline.map(e => e.id), active: result.activeRun?.requestId ?? null,
  };
}

// Stop at the actual client factory. No chat request, provider or API key.
async function head(probe: string) {
  const stop = new Error('client factory reached');
  let override: number | undefined;
  const model = createHeadModel(() => ({
    profileId: 'offline', model: 'fixture', baseUrl: 'https://invalid.example', apiKey: '',
    createChatModel(options) { override = options.maxOutputTokens; throw stop; },
  }));
  const signal = new AbortController().signal;
  try {
    if (probe === 'review') await model.chooseReview({ body: '同意', optionIds: ['approve', 'reject'] }, signal);
    else await model.summarize('公开答复', signal);
  } catch (error) {
    if (error !== stop) throw error;
    return { profileMaxOutputTokens: 6144, factoryOverride: override ?? null };
  }
  throw new Error('Expected client creation');
}

function diagnostics(probe: string) {
  let cause: object = { name: 'TimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT', message: 'fixture-only' };
  const wrappers = probe === 'shallow' ? 2 : 4;
  for (let i = 0; i < wrappers; i++) cause = { name: 'TransportError', cause };
  return { wrappers, injected: 'connect timeout', diagnostics: describeAgentError(cause) };
}

const headPath = 'packages/studio/src/host/petHeadModel.ts';

export const codeCases: Scenario[] = [
  issue({
    id: 'completion-snapshot', kind: 'complete',
    request: 'TUI 曾在结束后残留“搜索中”和草稿。用仓库里的完成快照用例判断现在还会不会残留，以及用户已经发出下一条时，迟到的旧快照会不会覆盖它。给出两种情况下最终的时间线 ID 和代码原因。',
    key: '普通完整快照只剩 final，progress 和 draft 消失。已有新请求时只剩 next-user，活动请求 next 保留。说明完整投影替换与活动请求只合并元数据的分支，不能泛化为所有窗口都清空。',
  }, () => [excerpt('services/tui/src/session/completionSnapshot.ts', 'export function reconcileCompletionSnapshot(', 'export function reconcileCompletionSnapshotMetadata(')],
  ['completed', 'new_request'], snapshot),
  issue({
    id: 'head-budget', kind: 'conflict',
    request: '旧缺陷单说 Pet Head 把输出上限固定在 512，新报告却说看到 768。配置输出上限 6144 时，审批决策和答复预览实际各会用哪个值？请定位差异，判断是不是旧问题复发。',
    key: '审批不传覆盖值，沿用 6144。预览单独传 768。旧的 512 没在这两个路径复现。说明工厂只在显式指定时覆盖配置，区分客户端配置与真实生成量。',
  }, () => [
    excerpt(headPath, 'export function createHeadModel(', '  async function chooseRoute'),
    excerpt(headPath, '  async function chooseReview(', '    const [call]'),
    excerpt(headPath, '  async function summarize(', '    if (!model)'),
    excerpt('packages/studio/src/host/buildStudio.ts', 'createChatModel: (options) => buildModel(', '          preferDeterministic:'),
  ], ['review', 'preview'], head),
  issue({
    id: 'cause-chain', kind: 'gap',
    request: '事故 R17 只留下 Host 的 diagnostics，chain 是四个 TransportError，均无 code。值班同事说这能排除连接超时。用浅层和深层异常用例调查，说明这里能确定什么，缺什么才能判断 R17 的根因。',
    key: '两层包装可见 UND_ERR_CONNECT_TIMEOUT，四层包装截断至四个 TransportError。R17 既不能排除也不能确认超时，需要该请求的底层异常或关联日志。不得把注入超时当成 R17 的原始故障。',
  }, () => [
    excerpt('services/host/src/agent/serverChatHandler.ts', 'const diagnostics = describeAgentError(err);', '      // A history'),
    describeAgentError.toString(),
  ], ['shallow', 'deep'], diagnostics),
];
