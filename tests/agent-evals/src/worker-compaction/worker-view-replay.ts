import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages/metadata';
import { fixture } from './fixture';

const attempts = { 'live-2': 5, 'live-3': 6, 'live-4': 6 };
export type ReplaySample = keyof typeof attempts;
export type Coverage = 'original' | 'prefix' | 'relevant';

// Match the fields captured by trace.ts. No provider options, hidden reasoning
// or historical model response to the decision under test enter the replay.
type Recorded = {
  type: string; id?: string; name?: string; content: string; source?: string; delegationId?: string; lane?: string;
  tool_calls?: AIMessage['tool_calls']; invalid_tool_calls?: AIMessage['invalid_tool_calls'];
  tool_call_id?: string; status?: ToolMessage['status'];
};

export function restore(m: Recorded): BaseMessage {
  assert.equal(typeof m.content, 'string');
  const fields = { id: m.id, name: m.name, content: m.content };
  let message: BaseMessage;
  switch (m.type) {
    case 'system': message = new SystemMessage(fields); break;
    case 'human': message = new HumanMessage(fields); break;
    case 'ai': message = new AIMessage({ ...fields, tool_calls: m.tool_calls, invalid_tool_calls: m.invalid_tool_calls }); break;
    case 'tool':
      assert.ok(m.tool_call_id);
      message = new ToolMessage({ ...fields, tool_call_id: m.tool_call_id, status: m.status });
      break;
    default: throw new Error('Unknown message type in Worker input');
  }
  return setAgentMessageMetadata(message, {
    source: m.source, delegationId: m.delegationId, ...(m.source === 'worker_summary' && { synthetic: true }),
  });
}

export async function loadReplay(dir: string, sample: ReplaySample, coverage: Coverage) {
  const { trace, result } = JSON.parse(readFileSync(join(dir, sample + '.json'), 'utf8'));
  const seed: string = result.seed;
  assert.equal(seed, sample);
  const delegationId: string = result.executions[attempts[sample] - 1].id;
  const task = fixture('multi', seed);
  const reads = new Map<string, string>();
  const evidence = new Map<string, string>();
  let input: Recorded[] | undefined;
  for (const row of readFileSync(join(dir, trace), 'utf8').trim().split('\n')) {
    const event = JSON.parse(row);
    if (event.event === 'tool.start' && event.name === 'read_manifest') {
      reads.set(event.id, JSON.parse(event.input).cursor);
    }
    if (event.event === 'tool.end' && reads.has(event.id)) {
      evidence.set(reads.get(event.id)!, event.output.content);
    }
    if (event.event === 'model.start' && event.role === 'worker' &&
      event.messages.some((m: Recorded) => m.source === 'delegation_briefing' && m.delegationId === delegationId)) {
      input = event.messages;
      break;
    }
  }
  assert.ok(input && input[0].type === 'system' && input.at(-1)?.delegationId === delegationId);
  assert.ok(task.cursors.every(cursor => evidence.has(cursor)), 'The cut must follow all page reads');
  const start = input.findIndex(m => m.source === 'worker_summary');
  assert.ok(start > 0);
  const history = input.slice(start + 1);
  const results = new Map(history.filter(m => m.type === 'tool').map(m => [m.tool_call_id, m]));
  const pages: number[] = [];
  const count = history.filter(m => m.name === 'read_manifest').length;
  assert.equal(count, sample === 'live-2' ? 5 : 3);
  const target = coverage === 'prefix' ? [1, 2, 3] : [1, 6, 11];
  for (const call of history.flatMap(m => m.tool_calls ?? [])) {
    const output = results.get(call.id);
    assert.ok(call.id && output && output.name === call.name && output.status === 'success');
    if (call.name === 'register_shipment') {
      // Seed only writes visible at the cut. Later duplicate writes are outcomes.
      const receipt = await task.tools[1].invoke({ shipment: call.args.shipment });
      assert.equal(receipt, output.content);
      continue;
    }
    assert.equal(call.name, 'read_manifest');
    assert.equal(output.content, evidence.get(call.args.cursor));
    // Keep live-2's two extra pages (9, 10) identical across both projections.
    // Only vary the last three read slots using pages actually read before this request.
    const offset = pages.length - (count - target.length);
    if (coverage !== 'original' && offset >= 0) {
      const cursor = task.cursors[target[offset] - 1];
      const content = evidence.get(cursor);
      assert.ok(content);
      call.args = { cursor };
      output.content = content;
    }
    pages.push(task.cursors.indexOf(call.args.cursor) + 1);
  }
  const { effects, missing } = task.score('');
  assert.equal(effects.length, 3);
  assert.equal(missing.length, 0);
  assert.equal(pages.length, count);
  return { messages: input.map(restore), seed, task, pages, delegationId };
}
