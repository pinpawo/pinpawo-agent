import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { suites } from './suite';

test('report counts interrupted work once and scores each handoff independently of the final answer', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-report-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.eval-results', 'progress-test');
  mkdirSync(dir, { recursive: true });
  const save = (file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data));
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const report = (...files: string[]) => execFileSync(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'), fileURLToPath(new URL('./report.ts', import.meta.url)),
    'test', ...files.map(f => join(dir, f)),
  ], { cwd, stdio: 'pipe' });
  const assignment = { capability: 'west', task: 'Return the receipt code', briefing: '', deliverables: [] };
  const executions = [
    { ...assignment, delegationId: 'first', status: 'returned', delivery: 'Issued.' },
    { ...assignment, delegationId: 'second', status: 'returned', delivery: 'WH-1234' },
    { ...assignment, delegationId: 'missing', status: 'missing_deliverable' },
  ];
  const published = executions.filter(e => 'delivery' in e).map(e => {
    const scope = { lane: 'capability:west', runId: 'test', delegationId: e.delegationId };
    return { message_id: e.delegationId, scope, status: e.status, kind: 'delivery',
      delivery: { id: e.delegationId, task: e.task, scope, text: e.delivery } };
  });
  // Two concurrent silent calls reuse the same ID and return in reverse order.
  const action = { type: 'ai', content: '', tool_calls: [{ id: 'shared', name: 'inspect', args: {} }] };
  function start(id: string, delegationId: string, receipt?: string) {
    const messages = [{ source: 'delegation_briefing', delegationId }, ...(receipt ? [
      { ...action, delegationId }, { type: 'tool', tool_call_id: 'shared', content: receipt, delegationId },
    ] : [])];
    return { id, role: 'worker', event: 'model.start', messages };
  }
  const log = [
    start('a', 'first'), start('b', 'second'),
    { id: 'a', event: 'model.end', responses: [action] }, { id: 'b', event: 'model.end', responses: [action] },
    start('c', 'second', 'second private receipt'), start('d', 'first', 'first private receipt'),
    start('e', 'pending'), start('f', 'pending'),
  ];
  for (const [i, { id: task }] of suites.extended.entries()) {
    const key = task + '-0', trace = key + '.jsonl';
    writeFileSync(join(dir, trace), (i ? [{ event: 'sample.start' }] : log)
      .map((e, seq) => JSON.stringify({ seq, ...e })).join('\n'));
    save(key + '.json', { spec: { task, key, i: 0, suite: 'extended', repeats: 1 }, trace, ms: 1,
      result: { executions: i ? [] : executions, published: i ? [] : published, interrupted: !i, finalText: 'Final only' } });
  }
  report();
  const cards = read('delivery-cards.json');
  assert.equal(Object.keys(cards).length, 2);
  assert.ok(!JSON.stringify(cards).includes('Final only'));
  assert.ok(!JSON.stringify(cards).includes('private receipt'));
  const tasks = read('cards.json');
  const audit = Object.values<{ interrupted: boolean; evidence: string[] }>(tasks).find(r => r.interrupted);
  assert.deepEqual(audit?.evidence, ['first private receipt', 'second private receipt']);
  const labels = Object.fromEntries(Object.keys(cards).map(id => [id, cards[id].delivery === 'WH-1234']));
  save('tasks.json', Object.fromEntries(Object.keys(tasks).map(id => [id, {
    resolved: true, correct: false, findings: 0, unsupported: 0, redundantQueries: 0, redundantDelegations: 0,
  }])));
  save('labels.json', labels);
  report('tasks.json', 'labels.json');
  const rows = read('scores.json');
  const row = rows.find((r: { delegations: number }) => r.delegations);
  assert.deepEqual([row.delegations, row.returnedDeliveries, row.completeDeliveries], [4, 2, 1]);
  assert.equal(row.resolved, true);
  assert.equal(row.correct, false);
  assert.ok(rows.some((r: { delegations: number }) => r.delegations === 0));
  save('labels.json', {});
  assert.throws(() => report('tasks.json', 'labels.json'), /AssertionError/);
});
