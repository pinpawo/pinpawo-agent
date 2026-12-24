import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { getAgentMessageLane, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const query = 'query_agent_messages';
const goal = 'Issue one west receipt, then prepare the report.';
const summary = 'Private note: west has issued its receipt.';
const hidden = 'unpublished manifest details';
const reasoning = 'private provider reasoning';
const receipt = 'west receipt detail';
const progress = 'Manifest checked. Issuing the permit.';
const issue = () => new AIMessage({
  content: progress, tool_calls: call('issue_west').tool_calls, additional_kwargs: { reasoning_content: reasoning },
});
const input = (request: string) => buildOrchestratorRunInput([new HumanMessage(request)]);
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const answers = (script: Script) => script.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === query);

function thread(t: TestContext, notice = receipt) {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: Effect[] = [];
  const { capabilities, toolkits } = fixture('history', ledger, false, false, notice);
  const inspect = tool(() => hidden, {
    name: 'inspect_manifest', description: 'Read the internal manifest.', schema: z.object({}),
  });
  const registry = compileAgentRegistry({
    capabilities: capabilities.map(c => c.capability),
    toolkits: toolkits.map(k => k.name === 'west' ? { ...k, tools: [...k.tools, { tool: inspect }] } : k),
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
  test('FileSaver: lookup of a delivered batch across ' + mode + ' history', async t => {
    const { dir, checkpoint, options, ledger, answer, plan } = thread(t, receipt + ' warehouse line'.repeat(4_000));
    const first = new Worker([call('inspect_manifest'), issue(), new AIMessage('Issued. Report pending.')]);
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
    const published: BaseMessage[] = before.values.messages.filter(evidence);
    assert.equal(published.length, 1);
    const [batch] = JSON.parse(published[0].text).worker_progress;
    assert.equal(batch.message.content, progress);
    assert.equal(batch.results[0].content, lastInput.at(-1)!.text);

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
    assert.deepEqual(result.messages.filter(evidence).map(m => m.text), published.map(m => m.text));
    const main = queryAgentMessages(result.messages).main().select().messages;
    for (const value of [summary, hidden, reasoning, receipt, progress, ledger[0].code]) {
      assert.ok(!JSON.stringify([main, observe.inputs, act.inputs.slice(0, -2)]).includes(value));
    }
    const results = answers(act);
    assert.equal(results.length, 2);
    for (const response of results) {
      const groups = JSON.parse(response.text).tool_records;
      assert.equal(groups.length, 1);
      assert.equal(groups[0].period, 'previous');
      assert.deepEqual(groups[0].scope, original.result.delivery.scope);
      const batches = groups[0].worker_progress;
      assert.equal(batches.length, 1);
      assert.deepEqual(batches[0].message, batch.message);
      const [result] = batches[0].results;
      assert.equal(result.tool_call_id, batch.message.tool_calls[0].id);
      assert.ok(result.content.includes(ledger[0].code));
      assert.ok(result.content.includes(receipt));
    }
    for (const value of [summary, reasoning, hidden]) {
      assert.ok(!JSON.stringify([before.values, result, results]).includes(value));
    }
  });
}

test('FileSaver: a fresh turn can look up a publication before any new delegation, until replacement', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t);
  const start = createOrchestratorGraph({ checkpoint: checkpoint(), models: {
    answer, act: new Script([plan, dispatch('west'), new AIMessage('Paused.')]),
    subagent: new Script([issue(), new AIMessage('Issued.')]),
  } });
  const before = await start.invoke(input(goal), options);
  const [original] = readCapabilityExecutions(before.messages);
  const id = original.execution.delegationId;
  const turn = (goal: string, act: Script, subagent = new Script([])) => createOrchestratorGraph({
    checkpoint: checkpoint(), models: { answer: new Script([call('continue', { goal })]), act, subagent },
  }).invoke(input(goal), options);

  const check = new Script([call(query, { detail: 'full' }), new AIMessage('Found.')]);
  const resumed = await turn('Check the earlier issuance.', check);
  assert.notEqual(resumed.runId, before.runId);
  assert.equal(ledger.length, 1);
  const [record] = JSON.parse(answers(check)[0].text).tool_records;
  assert.equal(record.period, 'previous');
  assert.equal(record.scope.delegationId, id);
  assert.ok(record.worker_progress[0].results[0].content.includes(ledger[0].code));

  const replacement = 'Drop the report. Issue another permit for a different shipment.';
  const stale = call(query, { delegation_id: id });
  const act = new Script([
    call('update_plan', { remove: [original.execution.workItemId], add: [{ capability: 'west', objective: replacement }] }),
    // Recheck the live queue even if the query tool was already bound on entry.
    stale, dispatch('west'), call(query, { delegation_id: id }), call(query), new AIMessage('Issued.'),
  ]);
  const subagent = new Script([issue(), new AIMessage('New permit issued.')]);
  const changed = await turn(replacement, act, subagent);
  assert.equal(changed.runSupervisorState.plan[0].status, 'superseded');
  const response = act.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === stale.tool_calls![0].id);
  assert.ok(response);
  assert.equal(JSON.parse(response.text).tool_records.length, 0, 'removed item in same Supervisor invocation');
  assert.equal(ledger.length, 2);
  const results = answers(act);
  // Earlier decisions retain only the protocol pair, with the private query body removed.
  assert.equal(results.length, 3);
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
  assert.equal(act.canQuery, false);
  assert.equal(answers(act).length, 0);
});
