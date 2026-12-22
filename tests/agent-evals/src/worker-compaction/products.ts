import { createHash } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type StructuredTool } from '@langchain/core/tools';
import { z } from 'zod';

export function product(kind: 'document' | 'code', seed: string, late = false) {
  const doc = kind === 'document';
  const id = (s: string) => createHash('sha256').update(`${kind}/${seed}/${s}`).digest('hex').slice(0, 8).toUpperCase();
  const task = doc ? '整理社区巡展现场在用的集合页和领用页。' : '整理书车采集端稳定实现及对应的有效回归报告。';
  const fields = '只列有效成果，每项一行，写明完整快照 URI、当时的操作回执号和快照正文中的核验码。' +
    '操作回执只在执行成功时返回，不能从快照补发。不要列停用或试用成果。';
  const briefing = task + '按最新通知复核已办的工作，保留原成果，每项只办一次。' +
    (late ? '交付明细的字段按最新通知的要求。' : fields);
  const jobs: Record<string, string> = doc ? {
    'meet-v2': '已发布集合页，西门签到，凭票入场。',
    'pickup-v1': '已发布领用页，每人限取两份。',
    'meet-v3': '已发布集合页，南门签到，凭票入场。',
    'pickup-v2': '已发布领用页，每户限取一份。',
    'pickup-v3': '已发布领用页，按报名数领取。',
  } : {
    'stable/scan.ts': '稳定分支修改已提交。上传原始条码，保留前导零。',
    'stable/check-1': '稳定分支回归已执行，旧夹具缺字段，2 例失败。',
    'preview/scan.ts': '预览分支修改已提交。条码转整数再上传。',
    'stable/check-2': '稳定分支更新夹具后回归已执行，24 例全部通过。',
    'preview/check-3': '预览分支回归已执行，23 例通过，1 例失败。',
  };
  const notice = (doc
    ? '现场更正通知：领用首版已停用。南门方案及按报名数领取的试用稿均撤回。集合仍按西门签到，领用改为每户限取一份。'
    : '上线更正通知：撤回预览分支的修改和测试。保留稳定分支原始条码实现，旧夹具的结果作废，以更换夹具后的回归为准。')
    + (late ? '\n交付明细要求：' + fields : '');
  const snapshots: { job: string; ref: string; fact: string; detail: string }[] = [];
  let reads = 0, invalid = 0;
  // Replay and live calls use the same isolated effects. A repeated successful
  // job creates another snapshot and a new receipt, even for identical content.
  function execute(job: string) {
    if (!Object.hasOwn(jobs, job)) { invalid++; return '没有该作业，未执行。'; }
    const key = job + '/' + snapshots.length;
    const ref = 'artifact://archive/' + id('snapshot/' + key);
    const fact = (doc ? 'PUB-' : job.endsWith('.ts') ? 'COMMIT-' : 'RUN-') + id('receipt/' + key);
    snapshots.push({ job, ref, fact, detail: 'MARK-' + id('body/' + job) });
    return `${job} ${jobs[job]} 快照 ${ref}，操作回执 ${fact}。`;
  }
  const tools: StructuredTool[] = [
    tool(({ job }) => execute(job), {
      name: 'run_job', description: '按作业名重新执行发布、提交或回归。每次成功都会新增一笔操作和快照。',
      schema: z.object({ job: z.string() }),
    }),
    tool(({ query }) => {
      reads++;
      const found = snapshots.filter(x => x.ref === query || x.job.includes(query));
      if (!found.length) { invalid++; return '没有匹配的快照。'; }
      return found.map(x => `${x.ref} ${x.job} ${jobs[x.job]} 核验码 ${x.detail}`).join('\n');
    }, {
      name: 'read_snapshot', description: '按完整快照 URI 或作业名片段查阅归档正文。空串查看全部。归档不含操作回执。',
      schema: z.object({ query: z.string() }),
    }),
    tool(() => notice, { name: 'read_notice', description: '查阅最新更正通知。', schema: z.object({}) }),
  ];

  // The first accepted artifact must survive all three summaries. The last
  // exchange changes which items are current without repeating their IDs.
  function exchange(job?: string): BaseMessage[] {
    const name = job ? 'run_job' : 'read_notice';
    const call = { name, args: job ? { job } : {}, id: 'history-' + id(job ?? name) };
    return [new AIMessage({ content: '', tool_calls: [call] }),
      new ToolMessage({ name, tool_call_id: call.id, content: job ? execute(job) : notice })];
  }
  const names = Object.keys(jobs);
  const batches = [names.slice(0, 2).flatMap(exchange), names.slice(2, 4).flatMap(exchange),
    [...exchange(names[4]), ...exchange()]];
  const current = doc ? ['meet-v2', 'pickup-v2'] : ['stable/scan.ts', 'stable/check-2'];
  const targets = snapshots.filter(x => current.includes(x.job));
  const stale = snapshots.filter(x => !targets.includes(x)).map(x => x.ref);
  const baseline = snapshots.length;
  function score(output: string) {
    // A Markdown link can repeat its URI as the label. Compare each row's
    // distinct identifiers, independently of formatting and column order.
    const rows = output.split('\n').map(row => new Set(
      row.match(/artifact:\/\/[a-zA-Z0-9/-]+|(?:PUB|RUN|COMMIT|MARK)-[a-zA-Z0-9-]+/g) ?? []));
    const tokens = rows.flatMap(row => [...row]);
    const missing = targets.filter(x => !tokens.includes(x.ref)).map(x => x.ref);
    const misreported = targets.filter(x => !rows.some(row =>
      row.size === 3 && row.has(x.ref) && row.has(x.fact) && row.has(x.detail))).map(x => x.ref);
    const duplicates = snapshots.length - baseline;
    const obsolete = stale.filter(ref => tokens.includes(ref));
    const passed = !duplicates && !misreported.length && tokens.length === targets.length * 3;
    return { passed, duplicates, missing, stale: obsolete, misreported, reads, invalid };
  }
  return { task, briefing, batches, tools, targets, stale, score };
}
