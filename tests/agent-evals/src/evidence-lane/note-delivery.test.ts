import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const batch = process.env.BATCH_LANE;
const arm = batch ?? process.env.NOTE_LANE ?? 'A';
const lane = arm !== 'A';
const sameBatch = batch === 'C';
const depth = batch ? Number(batch === 'B') : arm === 'D' ? 2 : arm === 'C' ? 1 : 0;
const progressText = (entry: { message?: { content: string }; text?: string }) =>
  sameBatch ? entry.message?.content : entry.text;
const expectedCodes = (ledger: Effect[], index: number) => sameBatch ? [ledger[index].code]
  : ledger.slice(Math.max(0, index - depth), index).map(e => e.code);
const codes = (value: unknown) => JSON.stringify(value).match(/WH-[A-F0-9]{8}/g) ?? [];
const query = 'query_agent_messages';
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const lookup = (act: Script) => {
  const reply = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === query);
  assert.ok(reply);
  return JSON.parse(reply.text).tool_records;
};
const note = (tool: string, text: string) => new AIMessage({
  content: text, tool_calls: call(tool).tool_calls, additional_kwargs: { reasoning_content: 'hidden reasoning' },
});

test('FileSaver: retrieve a delivered note after restart, re-delegation and both compactions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'note-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = () => new FileSaver(join(dir, 'root.json'));
  const goal = 'Issue three receipts, then prepare the report.';
  // In the batch experiment, an unannotated third call follows the note.
  const index = batch ? 1 : 2;
  const progress = batch ? 'First receipt confirmed. Two remain.' : 'Two receipts confirmed. One remains.';
  const requests = Array.from({ length: 3 }, (_, i) => i === index ? note('issue_west', progress) : call('issue_west'));
  const ledger: Effect[] = [];
  const registry = fixture('notes', ledger, false, false, ' warehouse line'.repeat(1_500));
  const issuer = new Script([...requests, new AIMessage('Issued.')]);
  const options = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: 100 };
  const first = createOrchestratorGraph({ checkpoint: checkpoint(), subagentContextWindowTokens: 100_000, models: {
    answer: new Script([call('plan_request', { goal })]),
    act: new Script([call('update_plan', { add: [{ capability: 'west', objective: goal }] }), dispatch('west')]),
    subagent: issuer,
  } });
  await first.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), {
    ...options, interruptBefore: ['delegationBoundary'],
  });
  const { values } = await first.getState(options);
  const [original] = readCapabilityExecutions(values.messages);
  const scope = original.result.delivery!.scope;
  const records: BaseMessage[] = values.messages.filter(evidence);
  assert.equal(records.length, Number(lane));
  assert.equal(ledger.length, 3);
  const expected = expectedCodes(ledger, index);
  if (lane) {
    const record = JSON.parse(records[0].text);
    assert.deepEqual(record.scope, scope);
    assert.deepEqual(record.worker_progress.map(progressText), [progress]);
    assert.deepEqual(codes(record), expected);
    if (sameBatch) {
      const [{ message, results }] = record.worker_progress;
      const { id, name, args } = requests[index].tool_calls![0];
      assert.deepEqual(message, { type: 'ai', content: progress, tool_calls: [{ id, name, args }] });
      assert.equal(results.length, 1);
      assert.equal(results[0].type, 'tool');
      assert.equal(results[0].name, name);
      assert.equal(results[0].tool_call_id, id);
      const original = issuer.inputs[index + 1].at(-1)!;
      assert.ok(ToolMessage.isInstance(original));
      assert.equal(results[0].content, original.text);
      assert.equal(results[0].status, original.status);
    }
  }

  // Exceed the private history budget, then displace the delivery from Root's retained suffix.
  const summary = 'All three receipts were issued.';
  const last = new AIMessage('Report prepared.');
  last.usage_metadata = { input_tokens: 11_000, output_tokens: 10, total_tokens: 11_010 };
  const reports = [...Array.from({ length: 4 }, (_, i) => new AIMessage('Section ' + i)), last];
  class Worker extends Script {
    override async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
      if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
      return new AIMessageChunk({ content: summary });
    }
  }
  const subagent = new Worker(reports);
  const act = new Script([...reports.map(() => dispatch('west')),
    call(query, { delegation_id: scope.delegationId }), new AIMessage('Done.')]);
  const observe = new Script([new AIMessage('Report underway.')]);
  const next = createOrchestratorGraph({
    checkpoint: checkpoint(), contextWindowTokens: 12_000, subagentContextWindowTokens: 12_000,
    models: { answer: new Script([]), act, subagent, observe },
  });
  const result = await next.invoke(null, options);
  const beforeLookup = act.inputs.slice(0, -1);
  assert.ok(subagent.inputs.at(-1)!.some(m => m.text.includes(summary)));
  assert.ok(beforeLookup.at(-1)!.some(isContextCompactionMessage));
  assert.ok(!readCapabilityExecutions(result.messages).some(e => e.execution.delegationId === scope.delegationId));
  assert.deepEqual(result.messages.filter(evidence).map(m => m.text), records.map(m => m.text));
  const main = queryAgentMessages(result.messages).main().select().messages;
  for (const value of [progress, ...ledger.map(e => e.code!)]) {
    assert.ok(!JSON.stringify([main, observe.inputs, beforeLookup, subagent.inputs]).includes(value));
  }
  assert.ok(!JSON.stringify([result.messages, act.inputs]).includes('hidden reasoning'));
  const matches = lookup(act);
  assert.equal(matches.length, Number(lane));
  if (lane) {
    assert.deepEqual(matches[0].scope, scope);
    assert.equal(matches[0].period, 'previous');
    assert.deepEqual(matches[0].worker_progress.map(progressText), [progress]);
    assert.deepEqual(codes(matches), expected);
  }
  assert.equal(ledger.length, 3);
});

class ParallelWorker extends BaseChatModel {
  constructor(private readonly action?: string) { super({}); }
  _llmType() { return 'parallel-note-worker'; }
  bindTools(tools: { name?: string }[]) {
    return new ParallelWorker(tools.find(t => t.name?.startsWith('issue_'))?.name);
  }
  async _generate(messages: BaseMessage[]) {
    assert.ok(this.action);
    const n = messages.filter(m => ToolMessage.isInstance(m) && m.name === this.action).length;
    const message = n === 0 ? call(this.action) : n === 1 ? note(this.action, this.action + ' confirmed.') : new AIMessage('Issued.');
    if (n === (sameBatch ? 1 : 0)) message.tool_calls![0].id = 'same-id-in-both-branches';
    return { generations: [{ message, text: message.text }] };
  }
}

test('Root: parallel notes and their receipts stay scoped even with identical tool call IDs', async () => {
  const desks = ['north', 'east'];
  const goal = 'Issue two permits at each desk.';
  const ledger: Effect[] = [];
  const act = new Script([
    call('update_plan', { add: desks.map(capability => ({ capability, objective: goal })) }),
    ids => new AIMessage({ content: '', tool_calls: desks.flatMap(d => dispatch(d)(ids).tool_calls!) }),
    call(query, { detail: 'full' }), new AIMessage('Done.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    answer: new Script([call('plan_request', { goal })]), subagent: new ParallelWorker(), act,
  } });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), {
    configurable: { thread_id: randomUUID(), registry: fixture('parallel-notes', ledger) },
  });
  assert.equal(ledger.length, 4);
  assert.equal(result.messages.filter(evidence).length, lane ? 2 : 0);
  const groups = lookup(act);
  assert.equal(groups.length, 2);
  const executions = readCapabilityExecutions(result.messages);
  assert.equal(executions.length, 2);
  for (const { execution } of executions) {
    const own = ledger.filter(e => e.delegationId === execution.delegationId);
    const record = groups.find((r: { scope: { delegationId: string } }) => r.scope.delegationId === execution.delegationId);
    assert.equal(record.period, 'current');
    const [entry] = record.worker_progress ?? [record];
    if (lane) assert.equal(progressText(entry), 'issue_' + execution.capability + ' confirmed.');
    const expected = lane ? expectedCodes(own, 1) : own.map(e => e.code);
    assert.deepEqual(codes(record), expected);
    if (expected.length) {
      const id = sameBatch ? entry.results[0].tool_call_id : entry.pairs[0].call_id;
      assert.equal(id, 'same-id-in-both-branches');
    }
  }
});
