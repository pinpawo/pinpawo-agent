import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { buildReviewSpec, compileAgentRegistry, defineInstructionDocument, readCapabilityExecutions } from '@pinpawo/pet-agent';
import { z } from 'zod';
import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';

const desks = ['north', 'east'];
const unreviewed = ['stop', 'drain', 'crash', 'fresh', 'fresh-drain', 'unreviewed-lost-ack'];
const beforeWrite = [...unreviewed.filter(s => !s.endsWith('lost-ack')), 'approved-stop', 'approved-drain', 'approved-crash'];
type Options = {
  dir: string;
  scenario: string;
  phase: string;
  onStart?: (desk: string) => void;
  wait?: Promise<void>;
};
type ModelCall = {
  phase: string;
  role: 'entry' | 'supervisor' | 'worker';
  desk?: string;
  rejected?: boolean;
};

function read<T>(dir: string, name: string): T[] {
  const path = join(dir, name);
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

export const effects = (dir: string) => read<{
  kind: 'write' | 'return'; phase: string; desk: string; code: string;
}>(dir, 'effects.jsonl');
export const attempts = (dir: string) => read<string>(dir, 'attempts.jsonl');
export const modelCalls = (dir: string) => read<ModelCall>(dir, 'models.jsonl');

class Model extends BaseChatModel {
  constructor(private readonly reply: (messages: BaseMessage[], action?: string) => AIMessage) { super({}); }
  _llmType() { return 'review-runtime'; }
  bindTools(tools: { name?: string }[]) {
    const action = tools.find(t => t.name?.startsWith('issue_'))?.name;
    return action ? new Model(messages => this.reply(messages, action)) : this;
  }
  async _generate(messages: BaseMessage[]) {
    const message = this.reply(messages);
    return { generations: [{ message, text: message.text }] };
  }
}

async function pause(opts: Options, signal?: AbortSignal) {
  opts.onStart?.('east');
  signal?.throwIfAborted();
  if (!opts.wait || !signal) return opts.wait;
  let abort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { await Promise.race([opts.wait, stopped]); }
  finally { signal.removeEventListener('abort', abort!); }
}

export function fixture(opts: Options) {
  const { dir, scenario, phase } = opts;
  function append(file: string, value: unknown) {
    appendFileSync(join(dir, file), JSON.stringify(value) + '\n', { mode: 0o600 });
  }
  const registry = compileAgentRegistry({
    capabilities: desks.map(name => ({ name, description: name, uses: [name],
      instructions: defineInstructionDocument({ content: 'Issue permits and report their codes.' }) })),
    toolkits: desks.map(desk => ({ name: desk, description: desk, tools: [{
      tool: tool(async (_, runtime: ToolRuntime) => {
        const signal = runtime.signal ?? runtime.config?.signal;
        append('attempts.jsonl', desk);
        const slow = desk === 'east' && (phase === 'start' || phase === 'resume');
        if (slow && beforeWrite.includes(scenario)) await pause(opts, signal);
        signal?.throwIfAborted();
        const code = randomUUID();
        append('effects.jsonl', { kind: 'write', phase, desk, code });
        // The external write has committed, but no return has reached the Worker.
        if (slow && scenario.endsWith('lost-ack')) await pause(opts, signal);
        append('effects.jsonl', { kind: 'return', phase, desk, code });
        return code;
      }, { name: 'issue_' + desk, description: 'Issue one permit.', schema: z.object({ sequence: z.number().int() }) }),
      ...(!unreviewed.includes(scenario) && { review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: desk },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }),
    }] })),
  });
  const answer = new Model(() => {
    append('models.jsonl', { phase, role: 'entry' });
    return new AIMessage({ content: '', tool_calls: [phase === 'fresh'
      ? { id: 'next', name: 'continue', args: {} }
      : { id: 'entry', name: 'plan_request', args: { goal: 'Issue permits at both desks.' } }] });
  });
  const act = new Model(messages => {
    append('models.jsonl', { phase, role: 'supervisor' });
    const items = visibleItems(messages);
    if (!items.length && phase === 'start') {
      return new AIMessage({ content: '', tool_calls: [{ id: 'plan', name: 'update_plan',
        args: { add: desks.map(capability => ({ capability, objective: capability })) } }] });
    }
    // Never consult the external ledger to decide what the Supervisor knows.
    const deliveries = readCapabilityExecutions(messages).flatMap(({ execution, result }) =>
      result.delivery ? [{ item: execution.workItemId, text: result.delivery.text }] : []);
    const missing = items.filter(i => i.status === 'pending' && !deliveries.some(d => d.item === i.id));
    if (missing.length && (phase === 'start' || phase === 'fresh')) {
      return new AIMessage({ content: '', tool_calls: missing.map(item => ({
        id: 'delegate-' + item.id, name: 'delegate_capability', args: { item: item.id },
      })) });
    }
    return new AIMessage(deliveries.map(d => d.text).join('\n') || '未收到交付');
  });
  const subagent = new Model((messages, action) => {
    if (!action) throw new Error('Expected a bound permit tool.');
    const desk = action.slice('issue_'.length);
    const last = messages.at(-1);
    const rejected = ToolMessage.isInstance(last) && last.status === 'error';
    append('models.jsonl', { phase, role: 'worker', desk, rejected });
    if (rejected) return new AIMessage('拒绝，未执行');
    const results = messages.filter(ToolMessage.isInstance).filter(m => m.name === action);
    const count = scenario === 'again' && desk === 'east' ? 2 : 1;
    if (ToolMessage.isInstance(last) && results.length >= count) {
      return new AIMessage(results.map(result => result.text).join('\n'));
    }
    const sequence = ToolMessage.isInstance(last) ? 2 : 1;
    return new AIMessage({ content: '', tool_calls: [
      { id: 'issue-' + sequence, name: action, args: { sequence } },
    ] });
  });
  return { registry, models: { answer, act, subagent } };
}
