import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { getAgentMessageLane, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { call, compactionHistory, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';
import { assertWorkerBriefing } from './worker-briefing';

const query = 'query_agent_messages';
const goal = 'Issue one west receipt, then prepare the report.';
const hidden = 'unpublished manifest details';
const reasoning = 'private provider reasoning';
const receipt = 'west receipt detail';
const progress = 'Manifest checked. Issuing the permit.';
const issue = () => new AIMessage({
  content: progress, tool_calls: call('issue_west').tool_calls, additional_kwargs: { reasoning_content: reasoning },
});
const input = (request: string) => buildOrchestratorRunInput([new HumanMessage(request)]);
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const historicalInput = (request: string) =>
  buildOrchestratorRunInput([...compactionHistory(), new HumanMessage(request)]);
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

class Supervisor extends Script {
  canQuery = false;
  override bindTools(tools: unknown[] = []) {
    this.canQuery = tools.some(t => t !== null && typeof t === 'object' && 'name' in t && t.name === query);
    return this;
  }
}

for (const mode of ['raw', 'main']) {
  test('FileSaver: direct reading of a delivered batch across ' + mode + ' history', async t => {
    const { dir, checkpoint, options, ledger, answer, plan } = thread(t, receipt + ' warehouse line'.repeat(4_000));
    const first = new Script([call('inspect_manifest'), issue(), new AIMessage('Issued. Report pending.')]);
    const start = createOrchestratorGraph({
      checkpoint: checkpoint(), subagentContextWindowTokens: 100_000,
      models: { answer, act: new Script([plan, dispatch('west')]), subagent: first },
    });
    await start.invoke(input(goal), { ...options, interruptBefore: ['delegationBoundary'] });
    // At this boundary both modes still have the same history. Measure
    // the whole temporary directory, without opening any checkpoint records.
    const bytes = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile()).reduce((n, f) => n + statSync(join(f.parentPath, f.name)).size, 0);
    t.diagnostic('FileSaver bytes after first delivery: ' + bytes);
    const before = await start.getState(options);
    const [original] = readCapabilityExecutions(before.values.messages);
    assert.ok(original.result.delivery);
    const lastInput = first.inputs.at(-1)!;
    for (const value of [hidden, receipt, reasoning]) assert.ok(JSON.stringify(lastInput).includes(value));
    const published: BaseMessage[] = before.values.messages.filter(evidence);
    assert.deepEqual(published.map(m => m.type), ['ai', 'tool', 'ai']);
    const [batch] = readPublishedNotes(published);
    assert.equal(batch.kind, 'progress');
    assert.equal(batch.message.content, progress);
    assert.equal(batch.results[0].content, lastInput.at(-1)!.text);

    const id = original.execution.delegationId;
    const retire = mode.includes('main');
    const last = new AIMessage('Report prepared.');
    if (retire) last.usage_metadata = { input_tokens: 11_000, output_tokens: 10, total_tokens: 11_010 };
    // Five subsequent exchanges displace the original delivery from the model's retained suffix.
    const intermediate = Array.from({ length: retire ? 4 : 0 }, (_, i) => new AIMessage('Section ' + i));
    // In the compacted case, inspect another delegation after Root has retired the first receipt.
    const replies = [...intermediate, last, ...(retire ? [new AIMessage('Verified.')] : [])];
    const worker = new Script([...replies]);
    const act = new Supervisor([
      ...replies.map(() => dispatch('west')),
      new AIMessage('Done.'),
    ]);
    const observe = new Script([new AIMessage('West issuance reported.')]);
    const next = createOrchestratorGraph({
      checkpoint: checkpoint(), contextWindowTokens: retire ? 12_000 : 100_000,
      subagentContextWindowTokens: 100_000,
      models: { answer: new Script([]), act, subagent: worker, observe },
    });
    const result = await next.invoke(null, options);
    const executions = readCapabilityExecutions(result.messages);
    const latest = executions.at(-1)!;
    assert.equal(latest.execution.workItemId, original.execution.workItemId);
    assert.equal(latest.metadata.runId, original.metadata.runId);
    assert.notEqual(latest.execution.delegationId, id);
    const retainedExecution = executions.filter(e => e.execution.delegationId === id);
    assert.deepEqual(retainedExecution.map(e => e.result), [original.result]);
    assert.equal(retainedExecution[0].messageId, original.messageId);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].delegationId, id);
    assert.ok(ledger[0].code);
    assert.equal(worker.inputs.length, replies.length);
    for (const input of worker.inputs) {
      const briefing = assertWorkerBriefing(input, [batch]);
      assert.ok(!briefing.text.includes(original.result.delivery.text));
      assert.deepEqual(briefing.text.match(/WH-[A-F0-9]{8}/g), [ledger[0].code]);
      for (const value of [reasoning, hidden]) assert.ok(!JSON.stringify(input).includes(value));
    }
    assert.equal(worker.inputs.at(-1)!.some(m => m.id === original.messageId), !retire);
    const atDecision = act.inputs.at(-1)!;
    assert.equal(atDecision.some(isContextCompactionMessage), retire);
    assert.equal(atDecision.some(m => m.id === original.messageId), !retire);
    assert.equal(observe.inputs.length, Number(retire));
    const retained = result.messages.filter(evidence);
    assert.equal(retained.length, published.length + replies.length);
    for (const source of published) assert.equal(retained.find(m => m.id === source.id)?.text, source.text);
    const main = queryAgentMessages(result.messages).main().select().messages;
    for (const value of [hidden, reasoning, receipt, progress, ledger[0].code]) {
      assert.ok(!JSON.stringify([main, observe.inputs]).includes(value));
    }
    assert.equal(act.canQuery, false);
    for (const decision of act.inputs) {
      // The main receipt may have left the retained suffix, but this run is still native.
      assert.deepEqual(decision.filter(evidence).slice(0, published.length).map(m => [m.id, m.text]),
        published.map(m => [m.id, m.text]));
      assert.deepEqual(readPublishedNotes(decision), [batch]);
    }
    for (const value of [reasoning, hidden]) {
      assert.ok(!JSON.stringify([before.values, result, act.inputs]).includes(value));
    }
  });
}

test('FileSaver: a published batch over the new Worker budget stops that attempt without replaying the write', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t, receipt + ' warehouse line'.repeat(4_000));
  const start = createOrchestratorGraph({
    checkpoint: checkpoint(), subagentContextWindowTokens: 100_000,
    models: { answer, act: new Script([plan, dispatch('west')]), subagent: new Script([issue(), new AIMessage('Issued.')]) },
  });
  await start.invoke(input(goal), { ...options, interruptBefore: ['delegationBoundary'] });
  const published = readPublishedNotes((await start.getState(options)).values.messages);
  const worker = new Script([]);
  const act = new Supervisor([dispatch('west'), new AIMessage('Report deferred.')]);
  const resumed = createOrchestratorGraph({
    checkpoint: checkpoint(), contextWindowTokens: 100_000, subagentContextWindowTokens: 12_000,
    models: { answer: new Script([]), act, subagent: worker },
  });
  const result = await resumed.invoke(null, options);
  const [first, retry] = readCapabilityExecutions(result.messages);
  assert.equal(first.execution.workItemId, retry.execution.workItemId);
  assert.equal(retry.result.stopReason, 'subagent_context_limit_reached');
  assert.equal(retry.result.delivery, null);
  assert.equal(result.workQueue?.items[0].status, 'pending');
  assert.equal(ledger.length, 1);
  assert.equal(worker.inputs.length, 0);
  assert.ok(published[0].results[0].content.includes(ledger[0].code!));
  assert.deepEqual(readPublishedNotes(result.messages), published);
  assert.deepEqual(readPublishedNotes(act.inputs.at(-1)!), published);
});

test('FileSaver: continue retains a superseded item’s Note across compaction without giving it to its replacement', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t, receipt.repeat(500));
  const start = createOrchestratorGraph({ checkpoint: checkpoint(), models: {
    answer, act: new Script([plan, dispatch('west'), new AIMessage('Paused.')]),
    subagent: new Script([issue(), new AIMessage('')]),
  } });
  const before = await start.invoke(input(goal), options);
  const [original] = readCapabilityExecutions(before.messages);
  assert.equal(original.result.delivery, null);
  const [batch] = readPublishedNotes(before.messages);
  assert.ok(batch.results[0].content.includes(ledger[0].code!));

  const replacement = 'Continue with a new shipment. Drop the report.';
  const act = new Supervisor([
    call('update_plan', { remove: [original.execution.workItemId], add: [{ capability: 'west', objective: replacement }] }),
    dispatch('west'), new AIMessage('Issued.'),
  ]);
  const subagent = new Script([issue(), new AIMessage('New permit issued.')]);
  const changed = await createOrchestratorGraph({ checkpoint: checkpoint(), contextWindowTokens: 12_000,
    models: { answer: new Script([call('continue', { goal: replacement })]), act, subagent,
      observe: new Script([new AIMessage('West permit issued.')]) },
  }).invoke(historicalInput(replacement), options);
  assert.notEqual(changed.runId, before.runId);
  assert.equal(changed.workQueue?.items[0].status, 'superseded');
  assert.equal(ledger.length, 2);
  assert.equal(act.canQuery, false);
  assert.equal(act.inputs.length, 3);
  for (const decision of act.inputs) {
    assert.ok(!decision.some(m => m.id === original.messageId));
    assert.deepEqual(readPublishedNotes(decision).filter(n => n.scope.delegationId === original.execution.delegationId), [batch]);
  }
  assert.ok(!JSON.stringify(subagent.inputs).includes(ledger[0].code!));
});

test('FileSaver: a new request hides superseded progress but keeps the earlier delivery searchable', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t);
  const start = createOrchestratorGraph({ checkpoint: checkpoint(), models: {
    answer, act: new Script([plan, dispatch('west'), new AIMessage('Paused.')]),
    subagent: new Script([issue(), new AIMessage('Issued.')]),
  } });
  const before = await start.invoke(input(goal), options);
  const [original] = readCapabilityExecutions(before.messages);
  const id = original.execution.delegationId;
  // Move the first run outside the retained suffix before checking the live work filter.
  const check = new Script([call(query, { kind: 'progress', detail: 'full' }), new AIMessage('Found.')]);
  const resumed = await createOrchestratorGraph({ checkpoint: checkpoint(), contextWindowTokens: 12_000,
    models: { answer: new Script([call('plan_request', { goal: 'Check the earlier issuance.' })]),
      act: check, subagent: new Script([]),
      observe: new Script([new AIMessage('West permit issued.')]) },
  }).invoke(historicalInput('Check the earlier issuance.'), options);
  assert.ok(!check.inputs[0].some(evidence));
  assert.notEqual(resumed.runId, before.runId);
  assert.equal(ledger.length, 1);
  const [record] = JSON.parse(answers(check)[0].text).records;
  assert.equal(record.kind, 'progress');
  assert.equal(record.period, 'previous');
  assert.equal(record.scope.delegationId, id);
  assert.ok(record.results[0].content.includes(ledger[0].code));

  const replacement = 'Drop the report. Issue another permit for a different shipment.';
  const stale = call(query, { message_id: record.message_id, detail: 'full' });
  const act = new Script([
    call('update_plan', { remove: [original.execution.workItemId], add: [{ capability: 'west', objective: replacement }] }),
    // Recheck the live queue even if the query tool was already bound on entry.
    stale, dispatch('west'), call(query, { delegation_id: id }), call(query), new AIMessage('Issued.'),
  ]);
  const subagent = new Script([issue(), new AIMessage('New permit issued.')]);
  const changed = await createOrchestratorGraph({ checkpoint: checkpoint(),
    models: { answer: new Script([call('plan_request', { goal: replacement })]), act, subagent },
  }).invoke(input(replacement), options);
  assert.equal(changed.workQueue?.items[0].status, 'superseded');
  const response = act.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === stale.tool_calls![0].id);
  assert.ok(response);
  assert.deepEqual(JSON.parse(response.text).records, [], 'removed item in same Supervisor invocation');
  assert.equal(ledger.length, 2);
  const results = answers(act);
  // Earlier decisions retain only the protocol pair, with the private query body removed.
  assert.equal(results.length, 3);
  const old = JSON.parse(results.at(-2)!.text).records;
  assert.equal(old.length, 1);
  assert.equal(old[0].kind, 'delivery');
  assert.equal(old[0].period, 'previous');
  assert.deepEqual(old[0].delivery, original.result.delivery);
  assert.equal(old[0].work_item_id, original.execution.workItemId);
  assert.deepEqual(JSON.parse(results.at(-1)!.text).records, old);
  const [direct] = readPublishedNotes(act.inputs.at(-1)!);
  assert.ok(direct.results[0].content.includes(ledger[1].code!));
  assert.ok(!JSON.stringify(subagent.inputs).includes(ledger[0].code!));
});

test('FileSaver: a silent delivery remains searchable after completion without exposing unannotated results', async t => {
  const { checkpoint, options, ledger, answer, plan } = thread(t);
  const act = new Supervisor([plan, dispatch('west'),
    ids => call('update_plan', { complete: [ids.west] }), new AIMessage('Delivered.')]);
  const graph = createOrchestratorGraph({ checkpoint: checkpoint(),
    models: { answer, act, subagent: new Script([call('issue_west'), new AIMessage('Issued.')]) } });
  const result = await graph.invoke(input(goal), options);
  assert.equal(ledger.length, 1);
  const [original] = readCapabilityExecutions(result.messages);
  assert.deepEqual(result.messages.filter(evidence).map(m => m.text), ['Issued.']);
  assert.equal(act.canQuery, false);
  const receipt = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability');
  assert.ok(receipt?.id);
  const { message_id } = JSON.parse(receipt.text);
  assert.equal(message_id, receipt.id);
  const check = new Supervisor([
    call(query, { kind: 'progress', detail: 'full' }),
    call(query, { message_id, detail: 'full' }),
    call(query, { work_item_id: original.execution.workItemId, detail: 'full' }),
    new AIMessage('Inspected.'),
  ]);
  const request = 'What did the previous Worker report?';
  const fresh = createOrchestratorGraph({ checkpoint: checkpoint(), contextWindowTokens: 12_000, models: {
    answer: new Script([call('delegate_once', { objective: request })]), act: check, subagent: new Script([]),
    observe: new Script([new AIMessage('Completed.')]),
  } });
  const recovered = await fresh.invoke(historicalInput(request), options);
  assert.deepEqual(recovered.workQueue?.items, []);
  assert.equal(check.canQuery, true);
  const [progress, byMessage, delivery] = answers(check);
  assert.deepEqual(JSON.parse(progress.text).records, []);
  const { records } = JSON.parse(delivery.text);
  assert.deepEqual(JSON.parse(byMessage.text).records, records);
  assert.equal(records.length, 1);
  assert.equal(records[0].message_id, message_id);
  assert.equal(records[0].kind, 'delivery');
  assert.equal(records[0].period, 'previous');
  assert.deepEqual(records[0].delivery, original.result.delivery);
  assert.ok(!JSON.stringify(check.inputs).includes(ledger[0].code!));
  assert.equal(ledger.length, 1);
});
