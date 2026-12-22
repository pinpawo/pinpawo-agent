import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import './eval';
import { source } from './locations-fixture';
import { grade, measure, visible } from './locations-score';
import type { Chain } from './locations';

const { Script, call } = await import('../queue-root-fixture');
const { locate, unnumbered } = await import('./locations');

const seed = 'locations-0';
const { targets: [one, two], path } = source(seed, 'stable');
const reply = (a = one, b = two) => [a, b].map(t =>
  [t.label, t.value, path + ':' + t.start + '–' + t.end].join(' ')).join('\n');

test('a precise citation must support the named result in the right file', () => {
  const check = (finalText: string) => grade({ seed, version: 'stable', finalText }).passed;
  assert.ok(check(reply()));
  assert.ok(check(reply().replace(one.start + '–' + one.end, String(one.start + 1))));
  assert.ok(!check(reply().replace(path, 'wrong.ts')));
  assert.ok(!check(reply().replace(one.start + '–' + one.end, String(one.start))));
  assert.ok(!check(reply().replace(one.start + '–' + one.end, '1–1680')));
  assert.ok(!check(reply({ ...two, label: one.label }, { ...one, label: two.label }).replace('\n', '；')));
  assert.ok(!check(reply({ ...one, value: two.value })));
  assert.ok(!check(reply().replace(one.value, two.value + ' or ' + one.value)));
  assert.ok(!visible(reply().replace(one.start + '–' + one.end, '1–1680'), seed)[0].location);
});

test('separate stale positions, stale values and mentions of an obsolete result', () => {
  const old = { seed, finalText: reply() };
  assert.ok(grade({ ...old, version: 'shift' }).answers.every(a => a.value && a.staleLine && !a.staleValue));
  assert.ok(grade({ ...old, version: 'replace' }).answers.every(a => a.staleLine && a.staleValue));
  const [a, b] = source(seed, 'replace').targets;
  assert.ok(grade({ seed, version: 'replace', finalText: reply(a, b) + '\n旧版已作废：' + one.value }).passed);
});

test('archived source is numbered while the new excerpt discloses no offsets', async () => {
  const result = new AIMessage('notes');
  result.usage_metadata = { input_tokens: 32, output_tokens: 9, total_tokens: 41 };
  const model = new Script([result]);
  const control = await unnumbered(0, 'C', model);
  assert.equal(control.tokens?.totalTokens, 41);
  const text = model.inputs[0][0].text;
  assert.ok(text.includes(one.start + ': export function ' + one.label));
  const [current] = source(seed, 'replace').targets;
  assert.ok(text.includes(current.value));
  assert.ok(!text.includes(current.start + ': export function ' + current.label));
});

test('real Root and child share three pre-edit summaries across fresh trials, scoring ignores read strategy', async () => {
  const chain: Chain = [];
  const script = new Script([new AIMessage('one'), new AIMessage('two'), new AIMessage(reply()), new AIMessage(reply())]);
  const stable = await locate(0, 'C', 'stable', script, chain);
  assert.equal(script.inputs.length, 4);
  assert.ok(script.inputs[0][0].text.includes(one.value) && script.inputs[0][0].text.includes(two.value));
  assert.ok(script.inputs[1][0].text.includes(chain[0].summary));
  assert.ok(script.inputs[2][0].text.includes(chain[1].summary));
  assert.ok(script.inputs[3].some(m => m.text === chain[2].summary));
  const [a, b] = source(seed, 'replace').targets;
  const read = () => call('view_file_chunk', { path, startLine: a.start, endLine: a.end });
  const changed = await locate(0, 'C', 'replace', new Script([read(), read(), new AIMessage(reply(a, b))]), chain);
  assert.equal(stable.inputHash, changed.inputHash);
  assert.deepEqual([measure(stable).passed, measure(stable).calls], [true, 0]);
  assert.deepEqual([measure(changed).passed, measure(changed).repeated], [true, 3]);
});
