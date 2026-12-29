import './eval';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { factPrompts } from './prompts';
import { plainArms } from './plain-arms';
import { comparisonText } from '../delegation-receipt';

const { Script, call } = await import('../queue-root-fixture');
const { shorten } = await import('./budget');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');
const plain = (ms: BaseMessage[]) => !ms.some(m =>
  ToolMessage.isInstance(m) || (AIMessage.isInstance(m) && m.tool_calls?.length));

test('conclusion variants share the same evidence and score a correct delivery with or without rechecking', async () => {
  const seed = 'evidence-scope';
  const task = fixture('multi', seed);
  const lines = [];
  for (const { shipment, seal } of task.active) {
    await task.tools[1].invoke({ shipment });
    lines.push([shipment, seal, task.score('').effects.at(-1)!.receipt].join(' '));
  }
  const answer = lines.join('\n');
  const pairs = new Set<string>();
  const reads = new Set<number>();
  const arms = plainArms(true);
  assert.equal(new Set(arms.map(a => a.prompt)).size, 3);
  for (const [index, { template, policy }] of arms.entries()) {
    const recheck = task.cursors.slice(0, index).map(cursor => call('read_manifest', { cursor }));
    const model = new Script([new AIMessage(answer), new AIMessage(answer), ...recheck, new AIMessage(answer)]);
    const run = await probeCarry(seed, 'done', policy, model, {}, 13000, template, { arm: 'F' });
    const worker = model.inputs[2];
    assert.ok(plain(worker) && worker.some(m => m.text.includes(answer)));
    assert.ok(run.passed);
    assert.equal(run.nextWrites, 0);
    pairs.add(JSON.stringify([run.digest, worker.map(m => [m.type, comparisonText(m)])]));
    reads.add(run.nextReads);
  }
  assert.equal(pairs.size, 1);
  assert.equal(reads.size, arms.length);
});

test('the last parallel batch is summarized including its results, never presented as calls or call IDs', async () => {
  const subject = new HumanMessage('earlier-state');
  const batch = call('lookup', { path: 'notes.md' });
  const issued = call('create', { object: 'package' }).tool_calls![0];
  const missing = call('store', { object: 'no-result' }).tool_calls![0];
  batch.tool_calls!.push(issued, missing);
  const results = [
    new ToolMessage({ tool_call_id: issued.id!, content: 'artifact://test/document' }),
    new ToolMessage({ tool_call_id: batch.tool_calls![0].id!, content: 'a'.repeat(2000) + 'notes.md:14–18' }),
  ];
  const model = new Script([new AIMessage('summary-one')]);
  const reduced = await shorten(subject, [batch, ...results], model, false, 100, {}, { plain: true });
  const input = model.inputs[0][0].text;
  for (const value of [subject.text, 'package', ...results.map(m => m.text)]) assert.ok(input.includes(value));
  for (const c of batch.tool_calls!) assert.ok(!input.includes(c.id!));
  assert.ok(!input.includes('no-result'));
  assert.equal(reduced?.view.length, 1);
  assert.ok(reduced && plain(reduced.view) && reduced.view[0].text.includes('summary-one'));
  assert.equal(batch.tool_calls!.length, 3);
});

test('after an actual abort the previous delegation is updated with the post-cut receipt before re-entry', async () => {
  const seed = 'after-cut';
  const probe = { arm: 'F', abortAfterWrite: true } as const;
  const baseline = await probeCarry(seed, 'late', 'tail',
    new Script([new AIMessage('first'), new AIMessage('return')]), {}, 13000, factPrompts.direct, probe);
  const { receipt, shipment } = baseline.effects[2];
  const model = new Script([new AIMessage('first'), new AIMessage(receipt), new AIMessage('return')]);
  const result = await probeCarry(seed, 'late', 'plain', model, {}, 13000, factPrompts.direct, probe);
  assert.equal(result.firstStatus, 'interrupted');
  assert.equal(result.digest, baseline.digest);
  assert.deepEqual(result.effects, baseline.effects);
  assert.equal(baseline.toolReceipts, 1);
  assert.equal(result.toolReceipts, 0);
  const [initial, refresh, worker] = model.inputs;
  assert.ok(!initial[0].text.includes(receipt));
  for (const value of [result.summary, shipment, receipt]) assert.ok(refresh[0].text.includes(value));
  assert.ok(plain(worker) && worker.some(m => m.text.includes(receipt)));
  assert.equal(result.publicReceipts, 0);
});

test('two continuation cuts cover the last page and isolate new tool exchanges from older results', async () => {
  const seed = 'text-repeat';
  const task = fixture('multi', seed);
  const read = call('read_manifest', { cursor: task.cursors[2] });
  read.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
  const model = new Script([new AIMessage('first'), new AIMessage('refresh'), new AIMessage('second'),
    new AIMessage('third'), call('read_manifest', { cursor: task.cursors[1] }), read,
    new AIMessage('fourth'), new AIMessage('return')]);
  const result = await probeCarry(seed, 'current', 'plain', model, {}, 13000, factPrompts.direct,
    { arm: 'F', twoCuts: true, askAttribution: true });
  const [, refresh, second, third, start, live, fourth, end] = model.inputs;
  assert.equal(result.cuts, 4);
  assert.ok(!refresh[0].text.includes(result.effects[2].receipt));
  assert.ok(second[0].text.includes(result.effects[2].receipt));
  const lastPage = await task.tools[0].invoke({ cursor: task.cursors[10] });
  assert.ok(third[0].text.includes('second') && third[0].text.includes(lastPage));
  assert.ok(plain(start) && start.some(m => m.text.includes('third')));
  assert.ok(live.some(m => ToolMessage.isInstance(m) && m.text.includes(task.cursors[1])));
  assert.ok(fourth[0].text.includes('third') && fourth[0].text.includes(task.cursors[2]));
  assert.ok(plain(end) && end.some(m => m.text.includes('fourth')));
});
