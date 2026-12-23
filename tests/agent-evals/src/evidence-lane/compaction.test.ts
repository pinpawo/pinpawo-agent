import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, RemoveMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { getAgentMessageLane, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const arm = Number(process.env.EVIDENCE_LANE ?? 0);
const lane = arm > 0;
const query = 'query_agent_messages';
const goal = 'Issue one west receipt, then prepare the report.';
const summary = 'Private note: west has issued its receipt.';
const hidden = 'unpublished manifest details';
const reasoning = 'private provider reasoning';
const receipt = 'west receipt detail';
const publish = () => arm === 3 ? call('collect_evidence') : call('publish_evidence', { tool: 'issue_west' });
const input = (request: string) => buildOrchestratorRunInput([new HumanMessage(request)]);
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const answers = (script: Script) => script.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === query);

function thread(t: TestContext, notice = receipt, retire = false) {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: Effect[] = [];
  const { capabilities, toolkits } = fixture('history', ledger, false, false, notice);
  const inspect = tool(() => hidden, {
    name: 'inspect_manifest', description: 'Read the internal manifest.', schema: z.object({}),
  });
  const registry = compileAgentRegistry({
    capabilities: capabilities.map(c => c.capability),
    toolkits: toolkits.map(k => k.name === 'west' ? { ...k, tools: [...k.tools, { tool: inspect }, ...(retire ? [{ tool: evict }] : [])] } : k),
  });
  const checkpoint = () => new FileSaver(join(dir, 'root.json'));
  const options = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: 100 };
  const answer = new Script([call('plan_request', { goal })]);
  const plan = call('update_plan', { add: [{ capability: 'west', objective: goal }] });
  return { dir, checkpoint, options, ledger, answer, plan };
}

class Worker extends Script {
  readonly summaries: BaseMessage[][] = [];
  override async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
    if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
    const chunk = BaseChatModel._convertInputToPromptValue(input).toChatMessages();
    this.summaries.push(chunk);
    return new AIMessageChunk({ content: chunk.some(m => m.text.includes(receipt) || m.text.includes(summary))
      ? summary : 'No receipt seen.' });
  }
}

class Supervisor extends Script {
  canQuery = false;
  override bindTools(tools: unknown[] = []) {
    this.canQuery = tools.some(t => t !== null && typeof t === 'object' && 'name' in t && t.name === query);
    return this;
  }
}

for (const mode of ['raw', 'main', 'private', 'private+main']) {
  test('FileSaver: selective publication across ' + mode + ' history', async t => {
    const { dir, checkpoint, options, ledger, answer, plan } = thread(t, receipt + ' warehouse line'.repeat(4_000));
    const issue = call('issue_west');
    issue.additional_kwargs.reasoning_content = reasoning;
    const first = new Worker([call('inspect_manifest'), issue, ...(lane ? [publish()] : []),
      new AIMessage('Issued. Report pending.')]);
    const start = createOrchestratorGraph({
      checkpoint: checkpoint(), subagentContextWindowTokens: 100_000,
      models: { answer, act: new Script([plan, dispatch('west')]), subagent: first },
    });
    await start.invoke(input(goal), { ...options, interruptBefore: ['delegationBoundary'] });
    // At this boundary all four modes still have the same history. Measure
    // the whole temporary directory, without opening any checkpoint records.
    const bytes = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile()).reduce((n, f) => n + statSync(join(f.parentPath, f.name)).size, 0);
    t.diagnostic('FileSaver bytes after first delivery: ' + bytes);
    const before = await start.getState(options);
    const [original] = readCapabilityExecutions(before.values.messages);
    assert.ok(original.result.delivery);
    assert.equal(first.summaries.length, 0);
    const lastInput = first.inputs.at(-1)!;
    for (const value of [hidden, receipt, reasoning]) assert.ok(JSON.stringify(lastInput).includes(value));
    assert.equal(before.values.messages.filter(evidence).length, Number(lane));

    const id = original.execution.delegationId;
    const retire = mode.includes('main');
    const compact = mode.includes('private');
    const last = new AIMessage('Report prepared.');
    if (retire) last.usage_metadata = { input_tokens: 11_000, output_tokens: 10, total_tokens: 11_010 };
    // Five subsequent exchanges displace the original delivery from Root's retained suffix.
    const intermediate = Array.from({ length: retire ? 4 : 0 }, (_, i) => new AIMessage('Section ' + i));
    const worker = new Worker([...intermediate, last]);
    const act = new Script([
      ...Array.from({ length: intermediate.length + 1 }, () => dispatch('west')),
      call(query), call(query, { delegation_id: id }), new AIMessage('Done.'),
    ]);
    const observe = new Script([new AIMessage('West issuance reported.')]);
    const next = createOrchestratorGraph({
      checkpoint: checkpoint(), contextWindowTokens: retire ? 12_000 : 100_000,
      subagentContextWindowTokens: compact ? 12_000 : 100_000,
      models: { answer: new Script([]), act, subagent: worker, observe },
    });
    const result = await next.invoke(null, options);
    const executions = readCapabilityExecutions(result.messages);
    const latest = executions.at(-1)!;
    assert.equal(latest.execution.workItemId, original.execution.workItemId);
    assert.equal(latest.metadata.runId, original.metadata.runId);
    assert.notEqual(latest.execution.delegationId, id);
    assert.equal(executions.some(e => e.execution.delegationId === id), !retire);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].delegationId, id);
    assert.ok(ledger[0].code);
    assert.equal(worker.summaries.flat().some(m => m.text.includes(receipt)), compact);
    assert.equal(worker.inputs.at(-1)!.some(m => m.text.includes(summary)), compact);
    assert.equal(worker.inputs.at(-1)!.some(m => m.text.includes(receipt)), !compact);
    const atDecision = act.inputs.at(-3)!;
    assert.equal(atDecision.some(isContextCompactionMessage), retire);
    assert.equal(atDecision.some(m => m.text.includes(id)), !retire);
    assert.equal(observe.inputs.length, Number(retire));
    assert.equal(result.messages.filter(evidence).length, Number(lane));
    const main = queryAgentMessages(result.messages).main().select().messages;
    for (const value of [summary, hidden, reasoning, receipt, ledger[0].code]) {
      assert.ok(!JSON.stringify([main, observe.inputs, atDecision]).includes(value));
    }
    const results = answers(act);
    assert.equal(results.length, 2);
    for (const response of results) {
      const groups = JSON.parse(response.text).tool_records;
      assert.equal(groups.length, Number(lane || !compact));
      if (!groups.length) continue;
      assert.equal(groups[0].period, 'previous');
      assert.deepEqual(groups[0].scope, original.result.delivery.scope);
      const pairs = groups[0].pairs;
      assert.equal(pairs.length, lane ? 1 : 2);
      assert.equal(pairs.at(-1).tool, 'issue_west');
      assert.ok(pairs.at(-1).output.includes(ledger[0].code));
      assert.ok(pairs.at(-1).output.includes(receipt));
      assert.equal(response.text.includes(hidden), !lane);
    }
    for (const value of [summary, reasoning, ...(lane ? [hidden] : [])]) {
      assert.ok(!JSON.stringify([before.values, result, results]).includes(value));
    }
  });
}

test('FileSaver: a fresh turn can look up a publication before any new delegation, until replacement', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t);
  const start = createOrchestratorGraph({ checkpoint: checkpoint(), models: {
    answer, act: new Script([plan, dispatch('west'), new AIMessage('Paused.')]),
    subagent: new Script([call('issue_west'), ...(lane ? [publish()] : []), new AIMessage('Issued.')]),
  } });
  const before = await start.invoke(input(goal), options);
  const [original] = readCapabilityExecutions(before.messages);
  const id = original.execution.delegationId;
  const turn = (goal: string, act: Script, subagent = new Script([])) => createOrchestratorGraph({
    checkpoint: checkpoint(), models: { answer: new Script([call('continue', { goal })]), act, subagent },
  }).invoke(input(goal), options);

  const check: Supervisor = new Supervisor([
    () => check.canQuery ? call(query, { detail: 'full' }) : new AIMessage('No records.'),
    new AIMessage('Found.'),
  ]);
  const resumed = await turn('Check the earlier issuance.', check);
  assert.notEqual(resumed.runId, before.runId);
  assert.equal(check.canQuery, lane);
  assert.equal(ledger.length, 1);
  assert.equal(answers(check).length, Number(lane));
  if (lane) {
    const [record] = JSON.parse(answers(check)[0].text).tool_records;
    assert.equal(record.period, 'previous');
    assert.equal(record.scope.delegationId, id);
    assert.ok(record.pairs[0].output.includes(ledger[0].code));
  }

  const replacement = 'Drop the report. Issue another permit for a different shipment.';
  const stale = call(query, { delegation_id: id });
  const act = new Script([
    call('update_plan', { remove: [original.execution.workItemId], add: [{ capability: 'west', objective: replacement }] }),
    // Recheck the live queue even if the query tool was already bound on entry.
    ...(lane ? [stale] : []), dispatch('west'), call(query, { delegation_id: id }), call(query), new AIMessage('Issued.'),
  ]);
  const subagent = new Script([call('issue_west'), ...(lane ? [publish()] : []), new AIMessage('New permit issued.')]);
  const changed = await turn(replacement, act, subagent);
  assert.equal(changed.runSupervisorState.plan[0].status, 'superseded');
  if (lane) {
    const response = act.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === stale.tool_calls![0].id);
    assert.ok(response);
    assert.equal(JSON.parse(response.text).tool_records.length, 0, 'removed item in same Supervisor invocation');
  }
  assert.equal(ledger.length, 2);
  const results = answers(act);
  // Earlier decisions retain only the protocol pair, with the private query body removed.
  assert.equal(results.length, lane ? 3 : 2);
  assert.deepEqual(JSON.parse(results.at(-2)!.text).tool_records, []);
  assert.deepEqual(results.at(-1)!.text.match(/WH-[A-F0-9]{8}/g), [ledger[1].code]);
  assert.ok(!JSON.stringify(subagent.inputs).includes(ledger[0].code!));
});

test('FileSaver: an unpublished delivery alone gives no persisted query access', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t);
  const act: Supervisor = new Supervisor([plan, dispatch('west'),
    () => act.canQuery ? call(query) : new AIMessage('Delivered.'), new AIMessage('Inspected.')]);
  const graph = createOrchestratorGraph({ checkpoint: checkpoint(),
    models: { answer, act, subagent: new Script([call('issue_west'), new AIMessage('Issued.')]) } });
  const result = await graph.invoke(input(goal), options);
  assert.equal(ledger.length, 1);
  assert.equal(result.messages.filter(evidence).length, 0);
  assert.equal(act.canQuery, !lane);
  assert.equal(answers(act).length, Number(!lane));
  if (!lane) assert.ok(answers(act)[0].text.includes(ledger[0].code!));
});

// Fault injection, separate from normal compaction. Remove just the source
// batch via the Worker's native reducer; keep the selection calls and replies.
type WorkerState = { messages: BaseMessage[]; collectedEvidence?: unknown[] };
const evict = tool((_, runtime: ToolRuntime<WorkerState>) => {
  const batch = runtime.state.messages.filter(m =>
    AIMessage.isInstance(m) && m.tool_calls?.some(c => c.name === 'issue_west')
    || ToolMessage.isInstance(m) && (m.name === 'issue_west' || m.name === 'inspect_manifest'));
  assert.equal(batch.length, 3);
  assert.equal(JSON.stringify(runtime.state.collectedEvidence ?? []).includes(receipt), arm >= 2);
  return new Command({ update: { messages: [
    ...batch.map(m => new RemoveMessage({ id: m.id! })),
    new ToolMessage({ name: 'evict_batch', tool_call_id: runtime.toolCallId!, content: 'Retired.' }),
  ] } });
}, { name: 'evict_batch', description: 'Remove the source batch before delivery.', schema: z.object({}) });

test('FileSaver: evict the batch after selection but before Worker delivery', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t, receipt, true);
  const issue = call('issue_west');
  const batch = new AIMessage({ content: '', tool_calls: [...call('inspect_manifest').tool_calls!, ...issue.tool_calls!] });
  const select = () => arm === 3 ? call('collect_evidence', { positions: [2] }) : publish();
  const worker = new Worker([batch, ...(lane ? [select(), select()] : []), call('evict_batch'), new AIMessage('Issued.')]);
  const act: Supervisor = new Supervisor([plan, dispatch('west'),
    () => act.canQuery ? call(query, { detail: 'full' }) : new AIMessage('No records.'), new AIMessage('Reported.')]);
  const graph = createOrchestratorGraph({ checkpoint: checkpoint(), models: { answer, act, subagent: worker } });
  const result = await graph.invoke(input(goal), options);
  assert.equal(ledger.length, 1);
  const { code } = ledger[0];
  assert.ok(code);
  const current = worker.inputs.at(-1)!;
  assert.ok(worker.inputs[1].some(m => m.text.includes(code)));
  assert.ok(!JSON.stringify(current).includes(code));
  const choices = current.filter(m => ToolMessage.isInstance(m) && m.name?.endsWith('_evidence'));
  assert.deepEqual(choices.map(m => JSON.parse(m.text).selected), lane ? [1, 1] : []);
  const [entry] = readCapabilityExecutions(result.messages);
  assert.equal(entry.result.status, 'returned');
  const records = result.messages.filter(evidence);
  assert.equal(records.length, Number(arm >= 2));
  const replies = answers(act);
  assert.equal(replies.some(m => m.text.includes(code)), arm >= 2);
  if (arm >= 2) {
    const [record] = JSON.parse(replies[0].text).tool_records;
    assert.equal(record.pairs.length, 1);
    assert.equal(record.pairs[0].call_id, issue.tool_calls![0].id);
    assert.ok(!JSON.stringify([records, replies]).includes(hidden));
  }
});
