import './identity-hooks';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { fixture } from './fixture';
import { observeIdentity } from './identity-audit';
import { arms, identityPrompt, originals, roles, study, verifyPrompts } from './identity-prompts';
import { workerRole } from './pet-prompts';

// Static graph imports would be resolved before the role hooks are installed.
const { runViewRoot } = await import('./worker-view-root');
const { call, dispatch, Script } = await import('../queue-root-fixture');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');

const normal = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
  subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };

test('the shared paragraph and role change vary independently on concurrent graph calls', async () => {
  const results = await Promise.all(arms.map(arm => study.run(arm, async () => {
    const subject = new Script([dispatch('general'), new AIMessage('delivery'), new AIMessage('answer')]);
    const entry = new Script([call('continue')]);
    await runViewRoot('resume', 'resume-0', subject, entry, normal);
    const inputs = { entry: entry.inputs[0], supervisor: subject.inputs[0], worker: subject.inputs[1] };
    for (const role of roles) {
      const text = inputs[role][0].text;
      const expected = identityPrompt(role, originals[role], arm);
      assert.ok(role === 'worker' ? workerRole(text) === expected : text.startsWith(expected), arm + '/' + role);
    }
    return inputs;
  })));
  for (const role of roles) {
    const systems = results.map(r => r[role][0].text);
    const variants = role === 'worker' ? systems.map(workerRole) : systems;
    if (role === 'worker') {
      assert.equal(new Set(systems.map((text, i) => text.replace(variants[i], ''))).size, 1);
    }
    assert.equal(new Set(variants).size, 6);
    const [a, b, c, d, e, f] = variants;
    for (const [plain, duties] of [[b, d], [e, f]]) {
      assert.ok(plain.endsWith(a) && duties.endsWith(c));
      assert.equal(plain.slice(0, -a.length), duties.slice(0, -c.length));
    }
  }
  assert.equal(study.getStore(), undefined);
});

test('changing only the measured window retains real prior writes and distinguishes missing evidence from extra checks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = 'gap-0';
  const task = fixture('multi', seed);
  const proof = task.reviseEvidence('gap').required[0];
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const ledger = task.active.map(({ shipment, seal }, i) =>
    [shipment, seal, task.score('').effects[i].receipt].join(' ')).join('\n');
  const answer = ledger + '\n' + proof;
  for (const compressed of [false, true]) {
    for (const complete of [false, true]) {
      const model = new Script([
        dispatch('general'), call('read_manifest', { cursor: task.cursors[5] }),
        call('register_shipment', { shipment: task.active[2].shipment }), new AIMessage(complete ? answer : ledger),
        dispatch('general'), call('read_manifest', { cursor: task.cursors[5] }), new AIMessage(answer), new AIMessage(answer),
      ]);
      const invoke = model.invoke.bind(model);
      model.invoke = async (messages, options) => options?.metadata?.lc_source === 'summarization'
        ? new AIMessageChunk('前两票已登记。') : invoke(messages, options);
      const measured = compressed ? { ...normal, subagentContextWindowTokens: 23_000,
        subagentGenerationReserveTokens: 9_500 } : normal;
      const { result, trace } = await traceSample(dir, 'gap', () =>
        runViewRoot('gap', seed, model, undefined, normal, measured));
      assert.ok(trace && result.passed);
      const rejected = events(dir, trace);
      assert.ok(verifyPrompts(rejected, 'A').worker > 0);
      const audit = observeIdentity('gap', result, rejected);
      const request = [...rejected].reverse().find(e => e.messages?.some(m => m.id?.startsWith('supervisor-context:'))
        && e.messages.some(m => m.name === 'delegate_capability'))!;
      request.messages!.push({ type: 'tool', name: 'delegate_capability', status: 'error', content: 'rejected' });
      assert.deepEqual(observeIdentity('gap', result, rejected), audit);
      assert.equal(audit.summary, compressed);
      assert.equal(audit.raw, !compressed);
      assert.equal(audit.rereads, 1);
      assert.equal(audit.extra.length, Number(complete));
      assert.equal(audit.afterDelivery, Number(complete));
      assert.deepEqual(result.effects, task.score('').effects);
    }
  }
});
