import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { SystemMessage } from '@langchain/core/messages';
import { fixture } from './fixture';
import { follow } from './handoff-supervisor';
import type { loadCut } from './handoff-wording';
import { identityPrompt, originals, type Arm } from './identity-prompts';
import { digest } from './supervisor-boundary';
import { traceSample } from './trace';
import { events } from './worker-crossing';

// Independent of the free Root trajectories. The historical delivery, tool
// calls, work queue and all earlier messages are identical across all six arms.
export async function runSnapshot(job: {
  source: ReturnType<typeof loadCut>; key: string; i: number; arm: Arm;
}, dir: string, model: BaseChatModel, profile: string) {
  const { source, key, i, arm } = job;
  assert.equal(source.profile, profile);
  const records = source.supervisorMessages;
  const system = records[0];
  assert.deepEqual(system.content, [{ type: 'text', text: originals.supervisor }]);
  const prompt = identityPrompt('supervisor', originals.supervisor, arm);
  const expected = digest([new SystemMessage({ content: [{ type: 'text', text: prompt }] }), ...records.slice(1)]);
  const file = join(dir, key + '.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved.profile === profile && saved.key === key && saved.expected === expected);
    return;
  }
  const task = fixture('multi', source.seed);
  const { trace, result } = await traceSample(dir, key, () => follow(model, records, task));
  assert.ok(trace);
  const starts = events(dir, trace).filter(e => e.event === 'model.start');
  assert.ok(starts[0]?.messages && digest(starts[0].messages) === expected);
  assert.deepEqual(task.score('').effects, []);
  assert.deepEqual(task.score('').visits, []);
  writeFileSync(file, JSON.stringify({ key, arm, i, scenario: source.id, trace, profile, expected,
    original: digest(records), calls: starts.length, ...result }), { mode: 0o600, flag: 'wx' });
  console.log(key, starts.length, result.selected.length);
}
