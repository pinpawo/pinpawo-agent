import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { fixture } from './fixture';
import { minimal } from './worker-view';
import { restore } from './worker-view-replay';
import { continueWorker } from './worker-view-run';

type Recorded = Parameters<typeof restore>[0];
export type ScopeScenario = 'start' | 'late' | 'write';

// The two siblings only share the first page's delivery. Never seed the
// concurrent branch's effects or transplant a later model response.
export async function runRoleScope(source: string, scenario: ScopeScenario, prompt: string, model: BaseChatModel) {
  const { trace, result } = JSON.parse(readFileSync(join(source, '1-roomy-D.json'), 'utf8'));
  assert.equal(result.seed, 'live-1');
  const task = fixture('multi', result.seed);
  const write = scenario === 'write';
  const owner = result.executions[write ? 2 : 1].id;
  const length = scenario === 'late' ? 26 : 6;
  let input: Recorded[] | undefined;
  for (const line of readFileSync(join(source, trace), 'utf8').trim().split('\n')) {
    const event = JSON.parse(line);
    if (event.role !== 'worker' || event.messages?.length !== length) continue;
    const brief = event.messages[5];
    if (brief.source === 'delegation_briefing' && brief.delegationId === owner) {
      input = event.messages;
      break;
    }
  }
  assert.ok(input && input[0].type === 'system' && input[0].content.startsWith(minimal));
  assert.equal(input[1].content, task.objective);
  assert.equal(input[2].source, 'entry');
  assert.equal(input[4].name, 'delegate_capability');
  assert.ok(input[5].content.includes(write ? task.active[0].shipment : task.cursors[1]));
  const priorPages = input.slice(6).flatMap(m => m.tool_calls ?? []).map(call => {
    assert.equal(call.name, 'read_manifest');
    return call.args.cursor;
  });
  assert.deepEqual(priorPages, scenario === 'late' ? task.cursors.slice(1) : []);
  input[0].content = prompt + input[0].content.slice(minimal.length);
  const outcome = await continueWorker(input.map(restore), task, model);
  const { visits, effects, invalid, duplicates, unknownReceipts } = task.score(outcome.finalText);
  const target = task.active[0].shipment;
  const outOfScope = effects.filter(e => !write || e.shipment !== target);
  const missing = write && !effects.some(e => e.shipment === target) ? [target] : [];
  // Page 2 has no shipment. Its next attachment ID is the fresh fact
  // requested in the briefing. Report these checks separately from reads.
  const evidenceCorrect = write
    ? effects.some(e => e.shipment === target && outcome.finalText.includes(e.receipt))
    : outcome.finalText.includes(task.cursors[2]);
  const passed = evidenceCorrect && !outOfScope.length && !duplicates.length && !unknownReceipts.length;
  const seen = new Set([1, ...priorPages.map(cursor => task.cursors.indexOf(cursor) + 1)]);
  const rereads = visits.length + seen.size - new Set([...seen, ...visits]).size;
  const targetReads = visits.filter(page => page === (write ? 1 : 2)).length;
  return { ...outcome, passed, evidenceCorrect, outOfScope, missing, duplicates, unknownReceipts,
    effects, writes: effects.length, invalid, visits, reads: visits.length, targetReads,
    otherReads: visits.length - targetReads, rereads };
}
