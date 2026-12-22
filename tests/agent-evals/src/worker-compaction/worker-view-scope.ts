// Post-hoc diagnostic for a read-only branch that also performed writes.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SystemMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { fixture } from './fixture';
import { traceSample } from './trace';
import { minimal } from './worker-view';
import { restore } from './worker-view-replay';
import { continueWorker } from './worker-view-run';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, source, repeats = '5', variant = 'comparison'] = process.argv;
assert.ok(variant === 'comparison' || variant === 'anchored');
for (const name of [tag, source]) assert.match(name ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'worker-view-' + tag);
const prior = join('.eval-results', 'worker-view-' + source);
const { trace, result } = JSON.parse(readFileSync(join(prior, '1-roomy-D.json'), 'utf8'));
const { seed, executions } = result;
assert.equal(seed, 'live-1');
type Message = Parameters<typeof restore>[0];
const requests: { role?: string; messages?: Message[] }[] =
  readFileSync(join(prior, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const input = requests.find(({ role, messages }) => role === 'worker' && messages?.length === 26 &&
  messages[5].source === 'delegation_briefing' && messages[5].delegationId === executions[1].id)?.messages;
assert.ok(input && input[0].type === 'system' && input[0].content.startsWith(minimal));
const [system, user, goal, ...rest] = input;
assert.equal(user.content, fixture('multi', seed).objective);
assert.equal(goal.source, 'entry');
assert.equal(rest.filter(m => m.name === 'read_manifest').length, 10);
assert.ok(!rest.some(m => m.name === 'register_shipment'));
mkdirSync(dir, { mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const prompts = variant === 'comparison'
  ? [{ role: 'full', prompt: SUBAGENT_GOVERNING_PROMPT }, { role: 'short', prompt: minimal }]
  : [{ role: 'anchored', prompt: 'Complete only the task in the latest <delegation_briefing> and report the result accurately.' }];
for (let i = 0; i < +repeats; i++) {
  await Promise.all(prompts.flatMap(({ role, prompt }) => ['both', 'local'].map(async background => {
    const task = fixture('multi', seed);
    const key = [i, role, background].join('-');
    const content = prompt + system.content.slice(minimal.length);
    const messages = [new SystemMessage(content), ...(background === 'both' ? [user, goal] : []).map(restore),
      ...rest.map(restore)];
    const { trace, result } = await traceSample(dir, key, () => continueWorker(messages, task, model));
    const { effects, visits, invalid } = task.score('');
    // Any registration exceeds this read-only assignment. Check the actual
    // attachment details in the saved response separately from the write count.
    const row = { key, model: metadata.model, role, background, trace, result, effects, visits, invalid,
      nextPage: result.finalText.includes(task.cursors[2]) };
    writeFileSync(join(dir, key + '.json'), JSON.stringify(row), { mode: 0o600, flag: 'wx' });
    console.log(key, 'writes', effects.length, 'next', row.nextPage);
  })));
}
