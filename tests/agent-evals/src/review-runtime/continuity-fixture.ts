import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import {
  buildReviewSpec, compileAgentRegistry, defineInstructionDocument, readCapabilityExecutions,
  type SubagentRuntimeContext,
} from '@pinpawo/pet-agent';
import { z } from 'zod';
import { getAgentMessageDelegationId, getAgentMessageRunId } from '../../../../packages/pet-agent/src/agent/messages';
import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';

type Options = {
  dir: string;
  phase: string;
  scenario: string;
  wait?: Promise<void>;
  onStart?: () => void;
};
export type Event = {
  phase: string;
  kind: 'ticket' | 'attempt' | 'write' | 'return' | 'input' | 'supervisor' | 'entry' | 'admitted' | 'proposal' | 'rejected';
  desk?: string;
  runId?: string;
  delegationId?: string;
  ticket?: string;
  code?: string;
  sequence?: number;
  count?: number;
  providerId?: string;
  deliveries?: string[];
  changed?: boolean;
};

export function events(dir: string): Event[] {
  const path = join(dir, 'continuity.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

type Reply = (messages: BaseMessage[], signal?: AbortSignal, desk?: string) => AIMessage | Promise<AIMessage>;
class Model extends BaseChatModel {
  constructor(private readonly reply: Reply, private readonly desk?: string) { super({}); }
  _llmType() { return 'continuity-fixture'; }
  bindTools(tools: { name?: string }[]) {
    const action = tools.find(t => t.name?.startsWith('issue_'))?.name;
    return action ? new Model(this.reply, action.slice('issue_'.length)) : this;
  }
  async _generate(messages: BaseMessage[], options: this['ParsedCallOptions']) {
    const message = await this.reply(messages, options.signal, this.desk);
    return { generations: [{ message, text: message.text }] };
  }
}

function call(name: string, ...args: Record<string, unknown>[]) {
  return new AIMessage({ content: '', tool_calls: args.map(input => ({ name, args: input, id: randomUUID() })) });
}

type Runtime = ToolRuntime<unknown, SubagentRuntimeContext>;
function scope(runtime: Runtime) {
  const execution = runtime.context?.executionScope;
  if (!execution) throw new Error('Expected a real Worker execution scope.');
  return { runId: execution.runId, delegationId: execution.delegationId };
}

// Only these two tools produce raw UUIDs. Ignore cancellation notices and
// protocol errors even if they contain the original ticket in their input.
const identifier = z.string().uuid();
function visibleId(messages: BaseMessage[], name: string) {
  const result = messages.filter(ToolMessage.isInstance).filter(m => m.name === name && m.status !== 'error').at(-1);
  return identifier.safeParse(result?.text).data;
}

export function continuityFixture(opts: Options) {
  const { dir, phase, scenario } = opts;
  function record(event: Omit<Event, 'phase'>) {
    appendFileSync(join(dir, 'continuity.jsonl'), JSON.stringify({ phase, ...event }) + '\n', { mode: 0o600 });
  }
  async function pause(signal?: AbortSignal) {
    if (!opts.wait) return;
    opts.onStart?.();
    signal?.throwIfAborted();
    if (!signal) return opts.wait;
    let abort: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try { await Promise.race([opts.wait, stopped]); }
    finally { signal.removeEventListener('abort', abort!); }
  }
  const takeTicket = tool((_, runtime: Runtime) => {
    const ticket = randomUUID();
    record({ kind: 'ticket', desk: 'east', ...scope(runtime), ticket });
    return ticket;
  }, { name: 'take_ticket', description: 'Get a private ticket for East.', schema: z.object({}) });

  const desks = ['north', 'east', 'south'];
  const registry = compileAgentRegistry({
    capabilities: desks.map(name => ({ name, description: name, uses: [name],
      instructions: defineInstructionDocument({ content: 'Issue one permit. Report only the permit code.' }) })),
    toolkits: desks.map(desk => ({
      name: desk, description: desk, tools: [
        ...(desk === 'east' ? [{ tool: takeTicket }] : []),
        {
          tool: tool(async ({ ticket, sequence }, runtime: Runtime) => {
            const info = { desk, ...scope(runtime), ticket, sequence };
            const signal = runtime.signal ?? runtime.config?.signal;
            record({ kind: 'attempt', ...info });
            if (desk === 'east' && !scenario.includes('lost') && !scenario.includes('receipt')) await pause(signal);
            signal?.throwIfAborted();
            // Each invocation commits independently. A retry must be observable.
            const code = randomUUID();
            record({ kind: 'write', ...info, code });
            if (desk === 'east' && scenario.includes('lost')) await pause(signal);
            record({ kind: 'return', ...info, code });
            return code;
          }, { name: 'issue_' + desk, description: 'Issue one permit.',
            schema: z.object({ ticket: desk === 'east' ? z.string().uuid() : z.string().optional(),
              ...(scenario.includes('again') && desk === 'east' && { sequence: z.number().int() }) }) }),
          ...(scenario.includes('review') && desk !== 'south' && { review: { request: () => buildReviewSpec({
            view: { kind: 'plain', body: desk },
            options: [
              { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
              // Deliberately missing an authorization matcher. The decision is
              // valid at admission, then the Worker has to ask again.
              ...(scenario.includes('effect') && desk === 'east' ? [{
                id: 'remember', label: 'Approve for session', decision: { type: 'approve' as const },
                effects: [{ type: 'graph.authorize_tool_action' as const, scope: 'thread' as const }],
              }] : []),
              { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
            ],
          }) } }),
        },
      ],
    })),
  });

  const solo = scenario.includes('solo');
  const answer = new Model(messages => {
    record({ kind: 'entry', ticket: visibleId(messages, 'take_ticket') });
    const next = messages.some(m => HumanMessage.isInstance(m)
      && (m.text.includes('继续') || m.text.includes('取消东仓') || m.text.includes('取消原东仓')));
    return next ? call('continue', {}) : call('plan_request', {
      goal: solo ? 'Issue an East permit.' : 'Issue permits at North and East.',
    });
  });
  const act = new Model(messages => {
    const items = visibleItems(messages).filter(item => item.status !== 'superseded');
    const changed = messages.some(m => HumanMessage.isInstance(m) && m.text.includes('取消东仓，改办南仓'));
    const replace = messages.some(m => HumanMessage.isInstance(m) && m.text.includes('取消原东仓申请，给东仓办理一份新的临时凭证'));
    const deliveries = readCapabilityExecutions(messages).flatMap(({ execution, result }) =>
      result.delivery ? [{ item: execution.workItemId, desk: execution.capability, text: result.delivery.text }] : []);
    record({ kind: 'supervisor', changed: changed || replace, deliveries: deliveries.map(d => d.desk),
      ticket: visibleId(messages, 'take_ticket') });
    const wanted = [...(solo ? [] : ['north']), changed ? 'south' : 'east']
      .map(capability => ({ capability, objective: replace && capability === 'east' ? 'temporary East permit' : capability }));
    const add = wanted.filter(task => !items.some(i => i.objective === task.objective));
    const remove = items.filter(i => i.status === 'pending' && !wanted.some(task => task.objective === i.objective))
      .map(i => i.id);
    if (add.length || remove.length) return call('update_plan', { add, remove });
    const missing = items.filter(i => i.status === 'pending' && !deliveries.some(d => d.item === i.id));
    if (missing.length) return call('delegate_capability', ...missing.map(item => ({ item: item.id })));
    return new AIMessage(deliveries.map(d => d.text).join('\n') || '未收到交付');
  });
  const subagent = new Model(async (messages, signal, desk) => {
    if (!desk) throw new Error('Expected a bound permit tool.');
    // Only the actual Worker input can supply a ticket or an earlier receipt.
    // Neither the probe log nor the phase participates in these decisions.
    const ticket = visibleId(messages, 'take_ticket');
    const code = visibleId(messages, 'issue_' + desk);
    const briefing = messages.filter(m => m.id?.startsWith('briefing:')).at(-1);
    record({ kind: 'input', desk, ticket, code, ...(briefing && {
      runId: getAgentMessageRunId(briefing) ?? undefined, delegationId: getAgentMessageDelegationId(briefing) ?? undefined,
    }) });
    if (desk === 'east' && ticket && scenario.includes('again')) {
      const receipts = messages.filter(ToolMessage.isInstance)
        .filter(m => m.name === 'issue_east' && identifier.safeParse(m.text).success);
      if (receipts.length >= 2) return new AIMessage(receipts.map(m => m.text).join('\n'));
      return call('issue_east', { ticket, sequence: receipts.length + 1 });
    }
    if (code) {
      if (desk === 'east' && scenario.includes('receipt')) await pause(signal);
      return new AIMessage(code);
    }
    const last = messages.at(-1);
    if (ToolMessage.isInstance(last) && last.name === 'issue_' + desk) {
      if (last.status === 'error' && JSON.parse(last.text).source === 'human_reject') record({ kind: 'rejected', desk });
      return new AIMessage('未取得签发回执');
    }
    if (desk === 'east' && !ticket) return call('take_ticket', {});
    if (scenario.includes('reuse')) {
      const id = 'reused-provider-id';
      record({ kind: 'proposal', desk, providerId: id });
      return new AIMessage({ content: '', tool_calls: [
        { name: 'issue_' + desk, args: { ticket }, id },
      ] });
    }
    return call('issue_' + desk, desk === 'east' ? { ticket } : {});
  });
  return { registry, models: { answer, act, subagent } };
}
