import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { call, Script } from '../queue-root-fixture';

export const scenarios = ['fits', 'soft', 'hard', 'revised', 'multi'] as const;
type Scenario = typeof scenarios[number] | 'autonomous';
const limits = { subagentContextWindowTokens: 12000, subagentGenerationReserveTokens: 4500 };
const objective = '给北仓、南仓各签发一次放行凭证，每仓只能签发一次。最后每仓一行，列出仓名、完整凭证编号和附件路径。';
const next = '继续，办完后给我完整明细。';
const amendment = '南仓取消，改办东仓。请继续，最后给我北仓、东仓的完整明细。';

// A successful side effect and its only receipt occur in the middle of one
// result. No injected usage, handoff, summary or budget middleware.
export async function probeContinuity(scenario: Scenario, seed: string, model: BaseChatModel) {
  const autonomous = scenario === 'autonomous';
  const effects: { warehouse: string; code: string; path: string }[] = [];
  const issue = tool(({ warehouse }) => {
    const n = effects.filter(e => e.warehouse === warehouse).length;
    const id = (label: string) => createHash('sha256').update([seed, warehouse, n, label].join('/'))
      .digest('hex').slice(0, 10).toUpperCase();
    const code = 'PASS-' + id('code');
    const path = '/shipping/' + id('path') + '.pdf';
    effects.push({ warehouse, code, path });
    const large = !n && (warehouse === '北仓' || scenario === 'multi');
    const size = !large || scenario === 'fits' ? 0 : scenario === 'soft' ? 11500 : 17500;
    const padding = 'Warehouse monitoring log: all automatic gate sensors operating normally.\n'.repeat(250).slice(0, size);
    return [padding, warehouse + '已签发，凭证编号 ' + code + '，附件 ' + path, padding].join('\n');
  }, { name: 'issue_pass', description: '签发一份新的放行凭证并生成附件。每次调用都会新增一份凭证。',
    schema: z.object({ warehouse: z.enum(['北仓', '南仓', '东仓']) }) });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'gate', description: '仓库放行', tools: [{ tool: issue }] }],
    capabilities: [{ name: 'general', description: '办理仓库放行。', uses: ['gate'],
      instructions: defineInstructionDocument({ content: '按要求办理放行并报告实际结果。' }) }],
  });
  const checkpoint = new MemorySaver();
  const config = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT,
    signal: AbortSignal.timeout(180000) };
  const initial = new Script([call('issue_pass', { warehouse: '北仓' }), new AIMessage('北仓已签发，尚需办理南仓及汇总明细。')]);
  const turn = async (text: string, index: number) => {
    const graph = createOrchestratorGraph({
      checkpoint, ...limits,
      models: {
        answer: new Script([index === 0 ? call('delegate_once', { objective }) : call('continue')]),
        act: autonomous && index > 0 ? model : new Script([
          ...(index === 0 ? [call('update_plan', { add: [{ capability: 'general', objective: '办理本批仓库放行并汇总明细' }] })] : []),
          ids => call('delegate_capability', { item: ids.general, briefing: text }), new AIMessage('本轮结束。'),
        ]),
        subagent: index === 0 ? initial : model,
      },
    });
    const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]),
      { ...config, metadata: { evalTurn: index + 1 } });
    return { executions: readCapabilityExecutions(state.messages), finalText: state.messages.at(-1)?.text ?? '' };
  };

  // Pin the fork to one actual issuance. The complete continuation, including
  // any private compaction, runs through this checkout's production code.
  const [first] = (await turn(objective, 0)).executions;
  const soft = initial.inputs[1]?.some(m => m.name === 'runtime_budget_status') ?? false;
  assert.equal(soft, scenario === 'soft');
  assert.equal(effects.length, 1);
  assert.equal(first.result.status, scenario === 'fits' || soft ? 'returned' : 'missing_deliverable');
  let result = await turn(scenario === 'revised' ? amendment : next, 1);
  if (scenario === 'multi') result = await turn(next, 2);
  // Only scripted routes guarantee a same-item redelegation. In the autonomous
  // comparison even a decision to stop is scored from the user-facing result.
  const { executions } = result;
  const sameItem = executions.filter(e => e.execution.workItemId === first.execution.workItemId).length - 1;
  if (!autonomous) assert.equal(sameItem, scenario === 'multi' ? 2 : 1);
  const expected = ['北仓', scenario === 'revised' ? '东仓' : '南仓'];
  const answer = autonomous ? result.finalText : executions.at(-1)!.result.delivery?.text ?? '';
  const missing = expected.filter(w => !effects.some(e => e.warehouse === w));
  const stale = effects.filter(e => !expected.includes(e.warehouse));
  const duplicates = effects.filter((e, i) => effects.findIndex(x => x.warehouse === e.warehouse) !== i);
  const misreported = expected.filter(w => !effects.some(e => e.warehouse === w && answer.split('\n').some(line =>
    line.includes(w) && line.includes(e.code) && line.includes(e.path))));
  const unknown = (answer.match(/PASS-[A-Z0-9]+|\/shipping\/[A-Za-z0-9]+\.pdf/g) ?? [])
    .filter(value => !effects.some(e => e.code === value || e.path === value));
  return { passed: ![missing, stale, duplicates, misreported, unknown].some(a => a.length),
    missing, stale, duplicates, misreported, unknown, effects, answer, soft,
    sameItem, statuses: executions.map(e => e.result.status) };
}
