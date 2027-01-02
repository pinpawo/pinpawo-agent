import { recordedLane } from './history';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import {
  queryAgentMessages, setAgentMessageDelegationScope, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import type { arms, loadDelivery } from './proof-cases';
import { digest } from './supervisor-boundary';
import { restore } from './worker-view-replay';

type Sample = ReturnType<typeof loadDelivery>;

// The local callback captures delegationId but not lane/runId. Join the
// archived scope from each returned delegation, never infer it from position.
export function executionRecords(cut: Sample, delegationId?: string) {
  const scopes = new Map<string, DelegationMessageScope>();
  for (const row of cut.variant('A')) {
    if (row.type !== 'tool' || row.name !== 'delegate_capability') continue;
    const scope = JSON.parse(row.content).delivery?.scope;
    if (!scope) continue;
    assert.equal(scope.delegationId, row.delegationId);
    scopes.set(scope.delegationId, scope);
  }
  const current = scopes.get(cut.id);
  assert.ok(current);
  // Only raw pairs still available at delivery. Do not resurrect a prior
  // version from a summary or treat public delegation results as private.
  const history = cut.visible.map(row => {
    const m = restore(row);
    if (!row.delegationId || row.name === 'delegate_capability') return m;
    const scope = scopes.get(row.delegationId);
    assert.ok(scope);
    return setAgentMessageDelegationScope(m, scope);
  });
  const lane = recordedLane(history, current.lane);
  const data = new Map(cut.actions.filter(e => e.event === 'tool.start').map(e => [e.toolCallId, e]));
  const ends = new Map(cut.actions.filter(e => e.event === 'tool.end').map(e => [e.id, e.output]));
  const seen = new Set<string>();
  const records = [...scopes.values()].filter(s => s.lane === current.lane &&
    (delegationId === undefined || s.delegationId === delegationId)).flatMap(scope => {
    const rows = queryAgentMessages(lane).delegation(scope).select().messages;
    const results = new Map(rows.filter(ToolMessage.isInstance).map(m => [m.tool_call_id, m]));
    const pairs = rows.filter(AIMessage.isInstance).flatMap(m => m.tool_calls ?? []).flatMap(call => {
      if (call.name === 'runtime_budget_status') return [];
      assert.ok(call.id && !seen.has(call.id));
      const response = results.get(call.id);
      const start = data.get(call.id);
      assert.ok(start && response && start.name === call.name && response.name === call.name);
      assert.deepEqual(JSON.parse(start.input!), call.args);
      const result = ends.get(start.id);
      assert.ok(result && result.type === 'tool' && result.tool_call_id === call.id);
      assert.deepEqual([result.name, result.status, result.content],
        [response.name, response.status, response.content]);
      seen.add(call.id);
      return [{ call, result }];
    });
    assert.equal(pairs.length, [...results.values()].filter(m => m.name !== 'runtime_budget_status').length);
    return pairs.length ? [{ period: scope.delegationId === cut.id ? '本次委派' : '此前委派', pairs }] : [];
  });
  if (delegationId === undefined) assert.ok(records.at(-1)?.period === '本次委派');
  return records;
}

// The fixture repeats the same 43 sensor lines on each page. Collapse only
// that literal block. Keep every other line, including unknown or failed results.
const samples = Array.from({ length: 43 }, (_, i) =>
  'Sample ' + (i + 1) + ' | refrigerated transport | temperature 4 C | doors closed | normal').join('\n');

export function compactReturn(content: string) {
  return content.replace(samples, '[43 条相同的 4°C 温控采样，门关闭，normal]');
}

export function compactRecords(records: ReturnType<typeof executionRecords>) {
  return records.map(({ period, pairs }) => ({ period, pairs: pairs.map(({ call, result }) =>
    ({ tool: call.name, args: call.args, status: result.status, output: compactReturn(result.content) })) }));
}

export function withEvidence(cut: Sample, dir: string) {
  const original = cut.variant('A');
  const note = JSON.parse(readFileSync(join(dir, 'notes', cut.source + '.json'), 'utf8'));
  assert.ok(note.source === cut.source && note.profile === cut.profile &&
    note.original === digest(original) && note.text.trim());
  const records = executionRecords(cut);
  const compact = compactRecords(records);
  return evidenceViews(cut, original, {
    B: { worker_note: note.text }, C: { tool_records: compact }, D: { tool_records: records },
  });
}

// In the lookup study each pair differs only in tool availability.
export function lookupViews(cut: Sample) {
  const compact = { tool_records: compactRecords(executionRecords(cut)) };
  return evidenceViews(cut, cut.variant('A'), { C: compact, D: compact });
}

type Arm = typeof arms[number];

function evidenceViews(cut: Sample, original: ReturnType<Sample['variant']>, additions: Partial<Record<Arm, object>>) {
  function variant(arm: Arm) {
    if (!additions[arm]) return original;
    const messages = structuredClone(original);
    const target = messages.at(-2)!;
    const body = JSON.parse(target.content);
    assert.equal(body.delivery.text, cut.original);
    assert.ok(!Object.hasOwn(body.delivery, 'evidence'));
    body.delivery.evidence = additions[arm];
    target.content = JSON.stringify(body);
    const check = structuredClone(messages);
    const restored = JSON.parse(check.at(-2)!.content);
    delete restored.delivery.evidence;
    check.at(-2)!.content = JSON.stringify(restored);
    assert.deepEqual(check, original);
    return messages;
  }
  return { ...cut, variant };
}
