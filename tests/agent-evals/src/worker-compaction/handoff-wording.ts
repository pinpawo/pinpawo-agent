import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import type { Recorded } from './supervisor-cut';
import { events } from './worker-crossing';
import { restore } from './worker-view-replay';

export const arms = ['A', 'B', 'C', 'D'] as const;
export type Arm = typeof arms[number];

// Measured decisions from the 20K observation cohort. The two gap-0
// requests are independent cuts, never a chain of generated answers.
export const cuts = [
  { id: 'edit', key: '1-correction-pr', worker: 111, supervisor: 114 },
  { id: 'scope', key: '1-gap-pr', worker: 115, supervisor: 118 },
  { id: 'pending', key: '0-gap-pr', worker: 103, supervisor: 106 },
  { id: 'pages', key: '0-gap-pr', worker: 125, supervisor: 128 },
  { id: 'coverage', key: '0-correction-pr', worker: 111, supervisor: 114 },
  { id: 'finished', key: '1-live-pr', worker: 89, supervisor: 92 },
] as const;
export type Cut = typeof cuts[number];

export function wording(instruction: string, arm: Arm) {
  const continuation = ' The parent can continue the same task from these results with a fresh budget. Ending this attempt does not mean the task is complete.';
  const remaining = 'State completed results, remaining work and the next necessary action, including pending operations.';
  if (arm === 'B' || arm === 'D') {
    instruction = instruction.replace("Deliver this attempt's useful results and evidence", 'Deliver useful results and evidence')
      .replace(continuation, '');
  }
  if (arm === 'C' || arm === 'D') {
    instruction = instruction.replace(remaining,
      'State completed results. If the task is unfinished, state what remains and the next necessary action, including pending operations.');
  }
  return instruction;
}

export function workerInput(records: Recorded[], arm: Arm) {
  const messages = records.map(restore);
  const request = records.at(-2)?.tool_calls?.[0];
  const response = records.at(-1)!;
  assert.ok(request?.name === 'runtime_budget_status' && request.id && response.tool_call_id === request.id);
  const notice = JSON.parse(response.content);
  assert.ok(notice.phase === 'finalize' && notice.reason === 'context_window');
  if (arm !== 'A') {
    notice.instruction = wording(notice.instruction, arm);
    messages[messages.length - 1] = restore({ ...response, content: JSON.stringify(notice) });
  }
  for (const message of messages.slice(-2)) {
    setAgentMessageMetadata(message, { synthetic: true, runtimeNotice: 'subagent_budget' });
  }
  return messages;
}

// Retain the original call, result envelope, earlier deliveries and work snapshot.
export function replaceDelivery(input: Recorded[], id: string, text: string) {
  const records = structuredClone(input);
  const matches = records.filter(m => m.type === 'tool' && m.name === 'delegate_capability' && m.delegationId === id);
  assert.equal(matches.length, 1);
  const result = JSON.parse(matches[0].content);
  assert.equal(result.delivery.scope.delegationId, id);
  result.delivery.text = text;
  matches[0].content = JSON.stringify(result);
  return records;
}

export function loadCut(cut: Cut, dir = '.eval-results/worker-view-stress-root-pr-v1') {
  const source = JSON.parse(readFileSync(join(dir, cut.key + '.json'), 'utf8'));
  assert.ok(source.mode === 'stress' && source.key === cut.key && source.arm === 'pr');
  const log = events(dir, source.trace);
  const worker = log.find(e => e.seq === cut.worker);
  const supervisor = log.find(e => e.seq > cut.worker && e.role === 'root');
  assert.ok(worker?.role === 'worker' && worker.messages && supervisor?.seq === cut.supervisor && supervisor.messages);
  const id = [...worker.messages].reverse().find(m => m.source === 'delegation_briefing')?.delegationId;
  const original = log.find(e => e.event === 'model.end' && e.id === worker.id)?.responses?.[0].content;
  assert.ok(id && original);
  assert.ok(isDeepStrictEqual(replaceDelivery(supervisor.messages, id, original), supervisor.messages),
    'Captured Worker output does not match the next Supervisor handoff');
  return { ...cut, seed: String(source.result.seed), profile: source.profile as string, delegation: id,
    workerMessages: worker.messages, supervisorMessages: supervisor.messages };
}
