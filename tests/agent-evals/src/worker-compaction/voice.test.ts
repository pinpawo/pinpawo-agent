import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import './eval';
import { comparisonText } from '../delegation-receipt';
const { Script, call } = await import('../queue-root-fixture');
const { briefCase } = await import('./brief');
const { probeCarry } = await import('./carry-replay');
const { replaySetup } = await import('./continuity');
const { fixture } = await import('./fixture');
const { conclusionPrompts } = await import('./prompts');
const { traceSample } = await import('./trace');

const handoff = (m: BaseMessage) => m.additional_kwargs.lc_source === 'worker_handoff';
function readAtThreshold(cursor: string) {
  const read = call('read_manifest', { cursor });
  read.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
  return read;
}

for (const branch of ['done', 'late', 'after'] as const) {
  test(`voice keeps the ${branch} summary and note body fixed until the first autonomous decision`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-voice-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seed = 'voice-' + branch;
    const scenario = branch === 'after' ? 'done' : branch;
    const task = fixture('multi', seed);
    const { brief, twoCuts } = briefCase('C', scenario);
    const setup = { arm: 'F', brief, twoCuts } as const;
    const frozen = randomUUID() + '\n' + randomUUID();
    const summary = randomUUID();
    // For "after", fork from the second Worker decision. The first reads
    // page four, triggering a new handoff and summary in this delegation.
    const initial = [branch === 'done' ? frozen : randomUUID(), randomUUID(), branch === 'done' ? summary : randomUUID()]
      .map(text => new AIMessage(text));
    if (branch === 'after') initial.push(readAtThreshold(task.cursors[3]));
    if (twoCuts) initial.push(new AIMessage(randomUUID()), new AIMessage(randomUUID()));
    if (branch !== 'done') initial.push(new AIMessage(frozen), new AIMessage(summary));
    const source = new Script([...initial, new AIMessage(randomUUID())]);
    const { trace } = await traceSample(dir, seed, () =>
      probeCarry(seed, scenario, 'plain', source, {}, 13000, conclusionPrompts.D, setup));
    assert.ok(trace);
    const first = source.inputs.at(-1)!;
    const original = first.find(handoff)!.text;
    const view = (input: BaseMessage[]) => input.map(m => handoff(m) ? null : [m.type, comparisonText(m)]);
    for (const voice of ['A', 'B', 'C'] as const) {
      const setupSummary: ReturnType<typeof replaySetup> = replaySetup(join(dir, trace), seed,
        branch === 'after' ? 3 : twoCuts ? 4 : 2, branch === 'after' ? 'after' : 'voice');
      const read = readAtThreshold(task.cursors[0]);
      const own = randomUUID();
      const answer = randomUUID();
      const live = new Script([read, new AIMessage(own), new AIMessage(randomUUID()), new AIMessage(answer)]);
      const result = await probeCarry(seed, scenario, 'plain', live, {}, 13000, conclusionPrompts.D,
        { ...setup, brief: { ...brief, voice }, setupSummary, setupReads: setupSummary.reads });
      const [before, writer, recap, after] = live.inputs;
      assert.deepEqual(view(before), view(first));
      assert.ok(before.some(m => m.text.includes(task.objective)));
      assert.ok(before.some(m => m.text.includes(summary)));
      assert.ok(!before.some(m => m.type === 'tool'));
      if (branch === 'after') {
        assert.equal(setupSummary.reads.length, 1);
        assert.equal(result.nextReads, 2);
        assert.deepEqual(result.visits.slice(-2), [4, 1]);
      }
      const notes = before.filter(handoff);
      assert.equal(notes.length, 1);
      const [note] = notes;
      assert.equal(note.type, voice === 'A' ? 'human' : 'ai');
      assert.equal(note.text === original, voice !== 'C');
      assert.equal(note.text.slice(note.text.indexOf('\n') + 1), frozen);
      assert.ok(writer.some(m => m.type === 'tool' && m.text.includes(task.cursors[0])));
      assert.ok(!recap.some(m => m.text.includes(own)));
      assert.deepEqual(after.filter(handoff).map(m => m.type), [note.type]);
      assert.ok(after.find(handoff)!.text.endsWith(own));
      assert.ok(!after.some(m => m.text.includes(frozen)));
      assert.equal(result.answer, answer);
    }
  });
}
