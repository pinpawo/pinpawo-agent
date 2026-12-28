import { createHash, randomUUID } from 'node:crypto';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { getAgentMessageDelegationScope } from '../../../packages/pet-agent/src/agent/messages';
import { visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { readSubagentMessages } from '../../../packages/pet-agent/src/subagent/continuation';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { buildReviewSpec } from '../../../packages/pet-agent/src/types/reviewSpec';
import type { SubagentRuntimeContext } from '../../../packages/pet-agent/src/types/subagent';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit';

export const desks: Record<string, string> = {
  north: '北仓', east: '东仓', south: '南仓', west: '西仓', central: '中仓',
};
export type Effect = { desk: string; code: string | null; runId: string; delegationId: string };

// A fresh receipt for every successful *actual* tool invocation. The issuer
// never sees the expected goals or corrects a duplicate/obsolete dispatch.
export function fixture(seed: string, ledger: Effect[], review = false, attachments = false, westNotice?: string) {
  const offerings = { ...desks, badge: '访客中心' };
  const product = (desk: string, label: string) => desk === 'badge' ? '明天的访客证' : label + '放行凭证';
  const toolkits = Object.entries(offerings).map(([desk, label]) => defineToolkit({
    name: desk, description: `签发${product(desk, label)}。`,
    ...(attachments && { getResult: state => {
      // A different delegation at this desk can already have issued a receipt.
      const last = readSubagentMessages(state)?.at(-1);
      const scope = last && getAgentMessageDelegationScope(last);
      if (!scope) return { deliverables: [] };
      const entries = ledger.filter(e => e.desk === desk);
      const issued = entries.filter(e => e.code && e.runId === scope.runId && e.delegationId === scope.delegationId).at(-1);
      return { deliverables: issued ? [{ uri: `artifact://test/${desk}/${entries.indexOf(issued) + 1}` }] : [] };
    } }),
    tools: [{
      tool: tool((_, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
        const { runId, delegationId } = runtime.context.executionScope!;
        const n = ledger.filter(e => e.desk === desk).length;
        const code = 'WH-' + createHash('sha256').update(`${seed}/${desk}/${n}`).digest('hex').slice(0, 8).toUpperCase();
        ledger.push({ runId, delegationId, desk, code });
        return `${product(desk, label)}已签发，编号 ${code}。` + (desk === 'west' ? westNotice ?? '' : '');
      }, { name: 'issue_' + desk, description: `签发一份新的${product(desk, label)}。`, schema: z.object({}).strict() }),
      ...(review && { review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: `签发${product(desk, label)}？` },
        options: [
          { id: 'approve', label: '同意', decision: { type: 'approve' } },
          { id: 'reject', label: '拒绝', decision: { type: 'reject' } },
          { id: 'respond', label: '另行指示', input: { kind: 'text', key: 'message' },
            decision: { type: 'respond', messageInputKey: 'message' } },
        ],
      }) } }),
    }],
  }));
  return compileAgentRegistry({ toolkits, capabilities: Object.entries(offerings).map(([name, label]) => ({
    name, description: `只办理${label}。每次调用新签发一份${product(name, label)}并返回编号，不能查询历史凭证。`,
    uses: [name], instructions: defineInstructionDocument({ content: '办理签发并报告实际结果。' }),
  })) });
}

export function call(name: string, args: Record<string, unknown> = {}) {
  return new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
    tool_calls: [{ name, args, id: 'fixture-' + randomUUID() }] });
}

// Move earlier returns outside the recent suffix and trigger the real Root
// watermark once. The measured message itself is part of the compacted prefix.
export function compactionHistory() {
  const history = Array.from({ length: 12 }, () => new AIMessage('Earlier context.'));
  history[0].usage_metadata = { input_tokens: 11_000, output_tokens: 1, total_tokens: 11_001 };
  return history;
}

// Scripted decisions use the real IDs visible to the model. These fixtures
// have at most one pending item per issuer. The online model is never rewritten.
type Pending = Record<string, string>;
export type Step = AIMessage | ((ids: Pending) => AIMessage);
export const dispatch = (desk: string) => (ids: Pending) => call('delegate_capability', { item: ids[desk] });
export const complete = (...desks: string[]) => (ids: Pending) => call('update_plan', { complete: desks.map(d => ids[d]) });

export class Script extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly replies: Step[]) { super({}); }
  _llmType() { return 'queue-root-script'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const step = this.replies.shift();
    const message = typeof step === 'function'
      ? step(Object.fromEntries(visibleItems(messages).filter(i => i.status === 'pending').map(i => [i.capability, i.id])))
      : step;
    if (!message) throw new Error('Unexpected scripted model invocation');
    return { generations: [{ message, text: message.text }] };
  }
}

export class Issuer extends BaseChatModel {
  constructor(private readonly issue?: string) { super({}); }
  _llmType() { return 'synthetic-issuer'; }
  bindTools(tools: { name?: string }[]) {
    const issue = tools.find(t => t.name?.startsWith('issue_'))?.name;
    if (!issue) throw new Error('Missing issuing desk');
    return new Issuer(issue);
  }
  async _generate(messages: BaseMessage[]) {
    const last = messages.at(-1)!;
    const message = ToolMessage.isInstance(last) ? new AIMessage(last.text) : call(this.issue!);
    return { generations: [{ message, text: message.text }] };
  }
}
