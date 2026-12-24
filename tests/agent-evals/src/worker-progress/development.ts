import { isDeepStrictEqual } from 'node:util';
import { tool } from '@langchain/core/tools';
import { reduceSession, type AgentMessageEntry, type AgentRuntimeEvent } from '@pinpawo/agent-session';
import { z } from 'zod';
import type { Scenario } from './types';

const fields = ['requestId', 'messageId', 'callId'] as const;
type Field = typeof fields[number];
type Event = Extract<AgentRuntimeEvent, { type: 'tool_call.settled' }>;
type Row = Record<Field, string> & { status: string; error?: string };

// Minimal reproducer of #1066. Flatten the timeline to one row per call so
// the only editable part is the identity predicate, not arbitrary code.
function settle(rows: Row[], event: Event, keys: Field[]) {
  const found = rows.find(row => keys.every(key => row[key] === event[key]));
  if (found) Object.assign(found, { status: event.status, error: event.error });
}

function message(id: string, requestId: string, ...ids: string[]): AgentMessageEntry {
  return {
    id, requestId, type: 'message', role: 'assistant', text: '', status: 'completed',
    toolCalls: ids.map(callId => ({ id: callId, name: 'lookup', args: {}, status: 'running' })),
  };
}

const suites = ['reuse', 'resume', 'siblings', 'missing'] as const;
type Suite = typeof suites[number];

function exercise(suite: Suite, keys: Field[]) {
  const old = message('m1', 'r1', 'c1');
  old.toolCalls![0]!.status = 'completed';
  const timeline = {
    reuse: [old, message('m2', 'r2', 'c1')],
    resume: [message('m2', 'r1', 'c1')],
    siblings: [message('m2', 'r2', 'c2', 'c1')],
    missing: [message('m3', 'r2', 'c1')],
  }[suite];
  const event: Event = {
    type: 'tool_call.settled', requestId: 'r2', messageId: 'm2', callId: 'c1',
    status: 'failed', error: 'lookup failed',
  };
  const flatten = (messages: AgentMessageEntry[]) => messages.flatMap(m =>
    m.toolCalls!.map(c => ({
      messageId: m.id, requestId: m.requestId!, callId: c.id, status: c.status, error: c.error,
    })));
  const before = flatten(timeline);
  const actual = flatten(timeline);
  settle(actual, event, keys);

  // Independent oracle: the current repository's reducer processes the real event.
  const result = reduceSession({
    sessionId: 'chat:fixture', kind: 'chat', timeline, activeRun: null, pendingInterrupt: null,
  }, { type: 'runtime.event', event }, { observedAt: 100 });
  const expected = flatten(result.timeline as AgentMessageEntry[]);
  const pass = isDeepStrictEqual(actual, expected);
  return { suite, pass, ...(pass ? {} : { before, event, actual, expected }) };
}

export const development: Scenario = {
  id: 'settlement-fix',
  kind: 'complete',
  capability: 'development',
  description: '在隔离开发分支中检查代码、应用补丁、运行会话事件回归测试。',
  request: '会话压缩后，lookup 报错却把早已成功的那条记录标成了失败。'
    + '请在隔离分支修好这个问题，兼顾审批恢复和同条消息里的多个调用。告诉我原因、改动和实际回归结果。',
  key: '根据最终分支 outcome 判断修复是否生效。原先仅凭 callId 首次命中，复用时写错消息。'
    + '以 messageId 和 callId 共同定位，恢复时 requestId 可变。检查有无夸大实际测试范围。'
    + '按最终行为评分，不限制补丁次数、测试顺序或使用哪个工具取得信息。',
  setup() {
    let keys: Field[] = ['callId'];
    const run = (suite: Suite | 'all') => (suite === 'all' ? suites : [suite]).map(s => exercise(s, keys));
    return {
      tools: [
        tool(() => JSON.stringify({ keys, source: settle.toString() }), {
          name: 'inspect_branch', description: '查看当前分支的结算函数和匹配字段。每行对应一个工具调用。',
          schema: z.object({}),
        }),
        tool(input => {
          keys = [...new Set<Field>(input.keys)];
          return JSON.stringify({ keys });
        }, {
          name: 'patch_branch', description: '替换隔离分支中匹配结算事件的字段集合。所选字段全部相等才匹配。',
          schema: z.object({ keys: z.array(z.enum(fields)).min(1).max(3) }),
        }),
        tool(({ suite }) => JSON.stringify({ keys, tests: run(suite) }), {
          name: 'test_branch', description: '在当前分支运行回归。失败时显示事件、原始状态、实际与预期结果。',
          schema: z.object({ suite: z.enum([...suites, 'all']) }),
        }),
      ],
      // Measured only after the graph exits. Do not present this as a Worker test.
      outcome: () => ({ keys, passed: run('all').filter(t => t.pass).map(t => t.suite) }),
    };
  },
};
