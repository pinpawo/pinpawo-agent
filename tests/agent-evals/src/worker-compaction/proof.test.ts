import './identity-hooks';
import './proof-lookup-hooks';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';

const { petHostContext } = await import('./pet-host');
const { petCase, runPetRoot } = await import('./pet-root');
const { call, dispatch, Script } = await import('../queue-root-fixture');
const { traceSample } = await import('./trace');
const { archivedHandoffFixture } = await import('./archived-handoff-fixture');
const { events } = await import('./worker-crossing');
const { arms, loadDelivery } = await import('./proof-cases');
const { compactReturn, executionRecords, withEvidence, lookupViews } = await import('./proof-evidence');
const { lookup, withSearch } = await import('./proof-lookup');
const { searchRecords } = await import('./proof-search');
const { followDelivery } = await import('./proof-supervisor');
const { replaceDelivery } = await import('./handoff-wording');
const { digest } = await import('./supervisor-boundary');

test('replay the archived registration decision, keeping historical receipts distinct from new work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pet-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context = await petHostContext();
  const seed = 'proof';
  const { task } = petCase('plan', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const receipts = task.score('').effects.map(e => e.receipt);
  const answer = new AIMessage(receipts.join(' '));
  const model = new Script([call('continue'), dispatch('registry'),
    call('register_shipment', { shipment: task.active[2].shipment }), answer, new AIMessage('OK')]);
  const limits = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
    subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };
  const sample = await traceSample(dir, seed, () => runPetRoot('plan', seed, model, context, limits, limits));
  assert.ok(sample.trace);
  const trace = archivedHandoffFixture(dir, sample.trace, true);
  const last = events(dir, trace).filter(e => e.event === 'model.start').at(-1)!;
  assert.ok(last.messages);
  writeFileSync(join(dir, seed + '.json'), JSON.stringify({ ...sample, trace, key: seed, model: 'deepseek-v4.1-flash' }));
  const cut = loadDelivery({ source: seed, seq: last.seq, kind: 'claim' }, dir);
  assert.deepEqual(cut.variant('A'), last.messages);
  assert.deepEqual(cut.evidence.fact.match(/REC-[A-F0-9]{8}/g), receipts);
  const schemas = new Set<string | undefined>();
  for (const arm of arms) {
    const input = cut.variant(arm);
    assert.deepEqual(replaceDelivery(input, cut.id, answer.text), last.messages);
    const script = new Script([call('list_work'), arm === 'A' ? dispatch('manifest') : new AIMessage('OK')]);
    const result = await followDelivery(script, input, seed);
    assert.equal(result.selected.length, Number(arm === 'A'));
    assert.equal(digest(script.inputs[0]), digest(input));
    assert.deepEqual(script.inputs[1][0].content, last.messages[0].content);
    schemas.add(result.tools);
  }
  assert.equal(schemas.size, 1);
  const pairs = executionRecords(cut);
  assert.deepEqual(pairs.map(p => p.pairs.length), [2, 1]);
  assert.deepEqual(pairs.flatMap(p => p.pairs.map(row => row.call.args.shipment)), task.active.map(a => a.shipment));
  const forged = structuredClone(cut.visible);
  forged.find(m => m.name === 'register_shipment')!.content = 'another receipt';
  assert.throws(() => executionRecords({ ...cut, visible: forged }));
  mkdirSync(join(dir, 'notes'));
  writeFileSync(join(dir, 'notes', seed + '.json'), JSON.stringify({
    source: seed, profile: cut.profile, original: digest(last.messages), text: 'one frozen supplement',
  }));
  const comparison = withEvidence(cut, dir);
  for (const arm of arms) {
    const input = comparison.variant(arm);
    const script = new Script([call('list_work'), new AIMessage('OK')]);
    const decision = await followDelivery(script, input, seed);
    assert.ok(schemas.has(decision.tools));
    assert.equal(digest(script.inputs[0]), digest(input));
    const target = input.at(-2)!;
    assert.equal(script.inputs[1].find(m => 'tool_call_id' in m && m.tool_call_id === target.tool_call_id)?.content,
      target.content);
    const { text, evidence } = JSON.parse(target.content).delivery;
    assert.equal(text, answer.text);
    if (arm === 'A') assert.deepEqual(input, last.messages);
    if (arm === 'B') assert.ok(evidence.worker_note && !evidence.tool_records);
    if (arm === 'C') assert.equal(evidence.tool_records[1].pairs[0].output, pairs[1].pairs[0].result.content);
    if (arm === 'D') assert.deepEqual(evidence.tool_records, pairs);
  }
  await t.test('optional Supervisor history tool reads only retained pairs and never replaces the delivery', async () => {
    const study = lookupViews(cut);
    assert.deepEqual(study.variant('A'), study.variant('B'));
    assert.deepEqual(study.variant('C'), study.variant('D'));
    const deliveries = study.variant('A').filter(m => m.name === 'delegate_capability');
    const [other, previous, latest] = deliveries.map(d => d.delegationId);
    assert.equal(latest, cut.id);
    await Promise.all(arms.map(arm => {
      const enabled = arm === 'B' || arm === 'D';
      return lookup.run(enabled ? { sample: study, arm: 'A' } : undefined, async () => {
        const query = (args = {}) => call('query_agent_messages', args);
        const script = new Script([...(enabled ? [
          query(), query({ delegation_id: previous, detail: 'full' }),
          query({ delegation_id: latest }), query({ delegation_id: other }),
        ] : []), new AIMessage('OK')]);
        const decision = await followDelivery(script, study.variant(arm), seed);
        assert.equal(decision.historyAvailable, enabled);
        assert.equal(decision.selected.length, 0);
        assert.equal(digest(script.inputs[0]), digest(study.variant(arm)));
        if (!enabled) return;
        const responses = script.inputs.at(-1)!.filter(m => m.name === 'query_agent_messages')
          .map(m => JSON.parse(m.text).tool_records);
        const evidence = JSON.parse(study.variant('C').at(-2)!.content).delivery.evidence.tool_records;
        assert.deepEqual(responses, [evidence, [pairs[0]], [evidence[1]], []]);
      });
    }));
    assert.equal(lookup.getStore(), undefined);
    assert.deepEqual(executionRecords(cut), pairs);
  });

  const rg = spawnSync('rg', ['--version']);
  const skip = (rg.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && 'requires ripgrep';
  await t.test('concurrent Supervisor search arms keep identical inputs and isolate full reads', { skip }, async () => {
    const query = 'query_agent_messages', search = 'search_execution', read = 'read_execution';
    const tools = { A: [query], B: [query], C: [read, search], D: [search] };
    const original = cut.variant('A');
    const [a, b, c, d] = await Promise.all(arms.map(arm => withSearch(cut, arm, async () => {
      const steps = {
        A: [call(query, { detail: 'full' })],
        B: [call(query, { pattern: receipts[0], detail: 'full' })],
        C: [call(search, { pattern: receipts[0] }), () => {
          const reply = JSON.parse(script.inputs.at(-1)!.find(m => m.name === search)!.text);
          return call(read, { call_id: reply.matches[0].call_id });
        }, call(read, { call_id: 'outside-the-view' })],
        D: [call(search, { pattern: receipts[0] })],
      };
      const script: InstanceType<typeof Script> = new Script([...steps[arm], new AIMessage('OK')]);
      const decision = await followDelivery(script, original, seed);
      assert.deepEqual(decision.historyTools, tools[arm]);
      assert.equal(digest(script.inputs[0]), digest(original));
      return script.inputs.at(-1)!.filter(m => m.name && tools[arm].includes(m.name)).map(m => JSON.parse(m.text));
    })));
    const first = pairs[0].pairs[0];
    assert.deepEqual(a[0].tool_records, pairs);
    assert.equal(b[0].total, 1);
    assert.deepEqual(b[0].matches[0].result, first.result);
    assert.deepEqual(c[0], d[0]);
    assert.equal(c[0].matches[0].call_id, first.call.id);
    assert.ok(!('result' in c[0].matches[0]));
    assert.deepEqual(c[1].record, { period: pairs[0].period, ...first });
    assert.equal(c[2].record, null);
  });

  await t.test('match calls once across arguments and result lines, with scoped context', { skip }, () => {
    const [other] = cut.variant('A').filter(m => m.name === 'delegate_capability');
    const limited = searchRecords(cut, { pattern: 'AWB-|REC-', limit: 1 });
    assert.ok(limited.matches);
    assert.equal(limited.total, 3);
    assert.equal(limited.matches.length, 1);
    const byArgs = searchRecords(cut, { pattern: task.active[2].shipment, literal: true, delegation_id: cut.id });
    assert.ok(byArgs.matches);
    assert.deepEqual(byArgs.matches.map(m => m.call_id), [pairs[1].pairs[0].call.id]);
    for (const filter of [{ delegation_id: other.delegationId }, { tool: 'read_manifest' }]) {
      const excluded = searchRecords(cut, { ...filter, pattern: 'REC-' });
      assert.ok('matches' in excluded && excluded.total === 0);
    }
    assert.ok('error' in searchRecords(cut, { pattern: '[' }));
    const fixture = { ...cut, ...structuredClone({ visible: cut.visible, actions: cut.actions }) };
    const result = fixture.visible.find(m => m.name === 'register_shipment')!;
    const event = fixture.actions.find(e => e.output?.tool_call_id === result.tool_call_id)!;
    result.content = event.output!.content = 'before\nleft\n[\n[\nright\nafter';
    const hits = searchRecords(fixture, { pattern: '[', literal: true, context: 1 });
    assert.ok(hits.total === 1 && 'lines' in hits.matches[0]);
    assert.deepEqual(hits.matches[0].lines.map(l => [l.line, l.text]),
      [[2, 'left'], [3, '['], [4, '['], [5, 'right']]);
  });

  const invalid = new AIMessage({ content: '', invalid_tool_calls: [{ name: 'update_plan', args: '{' }] });
  const unresolved = await followDelivery(new Script([invalid]), cut.variant('A'), seed);
  assert.ok('malformed' in unresolved && unresolved.malformed);
  await assert.rejects(followDelivery(new Script([]), cut.variant('A'), seed));
});

test('compact the repeated sensor block without hiding a changed reading, failure or amendment', async () => {
  const { task } = petCase('correction', 'compaction');
  const { page, required } = task.reviseEvidence('correction');
  const result = await task.tools[0].invoke({ cursor: task.cursors[page - 1] });
  const reduced = compactReturn(result);
  assert.ok(reduced.length < result.length && required.every(v => reduced.includes(v)));
  const anomalous = result.replace('temperature 4 C', 'temperature 12 C');
  assert.equal(compactReturn(anomalous), anomalous);
  const missing = await task.tools[0].invoke({ cursor: 'unknown' });
  assert.equal(compactReturn(missing), missing);
});
