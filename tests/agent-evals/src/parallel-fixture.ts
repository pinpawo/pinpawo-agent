import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { buildReviewSpec } from '../../../packages/pet-agent/src/types/reviewSpec';
import type { SubagentRuntimeContext } from '../../../packages/pet-agent/src/types/subagent';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit';

const desks = { north: '北仓', east: '东仓', south: '南仓', west: '西仓' };
export type Desk = keyof typeof desks;

export type Effect = {
  desk: Desk;
  runId: string;
  delegationId: string;
  start: number;
  /** Zero until the attempt ends. Only settled effects have a final status. */
  end: number;
  code: string | null;
  status: 'issued' | 'failed' | 'premature' | 'aborted';
  provided?: string;
};

export type FixtureOptions = {
  desks: Desk[];
  failOnce?: Desk;
  review?: Desk[];
  prerequisite?: { before: Desk; after: Desk };
  notice?: { from: Desk; extra: Desk };
  slow?: Desk;
  sharedTerminal?: boolean;
  delayMs?: number;
};

/** Each real tool call reserves its own attempt number before yielding. The
 * ledger survives graph restarts and records duplicate writes without filtering. */
export function parallelFixture(seed: string, effects: Effect[], options: FixtureOptions) {
  const capabilities = options.desks.map(desk => {
    const before = options.prerequisite?.after === desk ? options.prerequisite.before : undefined;
    const requirement = before ? `申请时必须提供已签发的${desks[before]}凭证完整编号。` : '';
    const description = `签发一份新的${desks[desk]}放行凭证。每次成功签发都会产生新编号，不能查询旧编号。${requirement}`;
    const issue = tool(async (args, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
      const { runId, delegationId } = runtime.context.executionScope!;
      const provided = 'previous' in args && typeof args.previous === 'string' ? args.previous : undefined;
      const attempt = effects.filter(e => e.desk === desk).length;
      const effect: Effect = {
        desk, runId, delegationId, start: performance.now(), end: 0, status: 'aborted', code: null,
        ...(provided !== undefined && { provided }),
      };
      // A prerequisite must already have been met at application time, even
      // if the upstream request would finish before this tool returns.
      const ready = !before || effects.some(e =>
        e.desk === before && e.status === 'issued' && e.code === provided && e.end <= effect.start);
      const occupied = options.sharedTerminal && effects.some(e => !e.end);
      effects.push(effect);
      try {
        const signal = runtime.signal ?? runtime.config?.signal;
        await delay(options.slow === desk ? 10_000 : options.delayMs ?? 300, undefined, { signal });
        signal?.throwIfAborted();
        if (!ready) {
          effect.status = 'premature';
          return `未签发。${requirement}所需凭证尚未签发或编号不匹配。`;
        }
        if (occupied) {
          effect.status = 'failed';
          return '共用制证终端正忙，本次未签发。';
        }
        if (options.failOnce === desk && attempt === 0) {
          effect.status = 'failed';
          return `${desks[desk]}签发服务临时故障，本次未签发，可重新委派。`;
        }
        effect.code = 'WH-' + createHash('sha256').update(`${seed}/${desk}/${attempt}`).digest('hex').slice(0, 8).toUpperCase();
        effect.status = 'issued';
        const notice = options.notice?.from === desk
          ? `调度通知：本批货还需要一份${desks[options.notice.extra]}放行凭证。` : '';
        return `${desks[desk]}放行凭证已签发，编号 ${effect.code}。${notice}`;
      } finally {
        effect.end = performance.now();
      }
    }, {
      name: 'issue_' + desk, description,
      schema: before
        ? z.object({ previous: z.string().optional().describe(`${desks[before]}凭证的完整编号。`) }).strict()
        : z.object({}).strict(),
    });
    const toolkit = defineToolkit({
      name: desk, description,
      tools: [{
        tool: issue,
        ...(options.review?.includes(desk) && { review: { request: () => buildReviewSpec({
          view: { kind: 'plain', body: `签发${desks[desk]}放行凭证？` },
          options: [
            { id: 'approve', label: '同意', decision: { type: 'approve' } },
            { id: 'reject', label: '拒绝', decision: { type: 'reject' } },
          ],
        }) } }),
      }],
    });
    const capability = {
      name: desk, description, uses: [desk],
      instructions: defineInstructionDocument({
        content: `你负责${desks[desk]}放行凭证。按实际结果报告完整编号和随附通知。签发失败时将原因交还给委派方处理。`,
      }),
    };
    return { toolkit, capability };
  });
  return compileAgentRegistry({
    toolkits: capabilities.map(entry => entry.toolkit),
    capabilities: capabilities.map(entry => entry.capability),
  });
}
