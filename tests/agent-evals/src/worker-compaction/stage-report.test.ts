import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture';
import { stageReport } from './stage-report';

const seed = 'stage-report';
async function sample() {
  const task = fixture('multi', seed);
  for (const item of task.active) await task.tools[1].invoke({ shipment: item.shipment });
  const rows = task.active.map(({ shipment, seal, page }, i) =>
    [shipment, seal, task.score('').effects[i].receipt, task.cursors[page]].join(' '));
  const finalText = rows.join('\n');
  return { task, result: { seed, ...task.score(finalText), finalText, linked: 3, elapsedMs: 47,
    interrupted: false, thresholds: ['a', 'b'], compacted: ['a', 'b'], cuts: 0, executions: [] } };
}

test('checklist changes, accepted executions and multiple handoffs are diagnostics only', async () => {
  const { result } = await sample();
  const item = { id: 'work', capability: 'general', status: 'pending', objective: 'whole' };
  const changed = { ...item, objective: 'rest' };
  const edit = (seq: number, items: (typeof item)[], status = 'success') => ({ seq, event: 'tool.end',
    output: { name: 'update_plan', status, content: JSON.stringify({ items }) } });
  const receipt = (delegationId: string) => ({ name: 'delegate_capability', delegationId,
    content: JSON.stringify({ delivery: { text: delegationId === 'b' ? result.finalText : 'partial' } }) });
  const briefing = (delegationId: string) => ({ source: 'delegation_briefing', delegationId });
  const supervisor = (seq: number, id: string, delegationId: string) => ({ seq, event: 'model.start', id, role: 'root',
    messages: [receipt(delegationId), { id: 'supervisor-progress:boundary:' + id }] });
  const end = (seq: number, id: string) => ({ seq, event: 'model.end', id, usage: { totalTokens: seq } });
  const first = { item: item.id, id: 'a', task: item.objective, briefing: 'initial', status: 'returned', delivery: 'partial' };
  const executions = [first, { ...first, id: 'b', briefing: 'revised', delivery: result.finalText },
    { ...first, id: 'c', task: changed.objective, briefing: 'revised', delivery: result.finalText }];
  const { metrics } = stageReport('sources', { ...result, executions }, [
    edit(1, [item]), supervisor(2, 'sup', 'a'), end(3, 'sup'), edit(4, [changed], 'error'), edit(5, [item]),
    { seq: 6, event: 'model.start', role: 'summary', id: 'sum', messages: [briefing('a')] },
    { ...end(7, 'sum'), responses: [{ content: 'memory' }] },
    { seq: 8, event: 'model.start', role: 'worker', id: 'worker',
      messages: [receipt('a'), { source: 'worker_summary', content: 'memory' }, briefing('b')] }, end(9, 'worker'),
    { ...supervisor(10, 'sup2', 'b'), time: 10 }, end(11, 'sup2'), edit(12, [changed]),
    edit(13, [{ ...changed, status: 'completed' }]),
    { seq: 14, event: 'model.start', role: 'worker', id: 'retry', messages: [receipt('a'), briefing('c')] },
    end(15, 'retry'), { seq: 16, event: 'tool.start', name: 'read_manifest' },
    { ...supervisor(17, 'final', 'b'), time: 38 }, end(18, 'final'),
  ]);
  assert.equal(metrics.passed, 1);
  assert.deepEqual([metrics.allFieldsVisible, metrics.furtherDispatchCases, metrics.furtherDispatches,
    metrics.furtherReads], [1, 1, 1, 1]);
  assert.deepEqual([metrics.stages, metrics.multiStage, metrics.seenBySupervisor, metrics.seenByWorker], [2, 1, 2, 1]);
  assert.deepEqual([metrics.taskChanges, metrics.briefingOnly, metrics.updated, metrics.completed], [1, 1, 1, 1]);
  assert.deepEqual([metrics.continuations, metrics.continuedTwice, metrics.resumedTaskChanges, metrics.unchanged], [2, 1, 1, 0]);
  assert.deepEqual([metrics.resumedInputs, metrics.priorVisible, metrics.freshSummary, metrics.bothVisible], [2, 1, 1, 1]);
  assert.deepEqual([metrics.furtherIntervals, metrics.furtherMs, metrics.furtherTokens], [1, 28, 26]);
  assert.deepEqual([metrics.supervisorTokens, metrics.summaryTokens, metrics.workerTokens, metrics.tokens], [32, 7, 24, 63]);
  assert.equal(metrics.elapsedMs, 47);
  const direct = stageReport('sources', { ...result, executions: [first], thresholds: [], compacted: [] }, []);
  assert.equal(direct.metrics.passed, metrics.passed);
  assert.equal(direct.metrics.multiStage, 0);
});

test('distinguish duplicate writes, missing citations and interruption after completed work', async () => {
  const { task, result } = await sample();
  const noRefs = result.finalText.split('\n').map(row => row.split(' ').slice(0, 3).join(' ')).join('\n');
  const omitted = stageReport('sources', { ...result, finalText: noRefs, linked: 0, passed: false }, []);
  assert.deepEqual([omitted.metrics.detailsCorrect, omitted.metrics.allLinked, omitted.metrics.passed], [1, 0, 0]);
  const stopped = stageReport('multi', { ...result, ...task.score(''), interrupted: true, finalText: '', executions: [
    { id: 'a', item: 'work', task: 'whole', briefing: 'initial', status: 'missing_deliverable' },
  ] }, [{ seq: 1, event: 'model.start', role: 'worker', id: 'unfinished' }]);
  assert.deepEqual([stopped.metrics.stages, stopped.metrics.unmetered, stopped.metrics.missingFinalAfterWrites], [0, 1, 1]);
  assert.deepEqual([stopped.metrics.hardStops, stopped.metrics.missingDeliverables], [0, 1]);
  const recovered = stageReport('multi', { ...result, stops: Array(2).fill('subagent_context_limit_reached') }, []);
  assert.deepEqual([recovered.metrics.hardStops, recovered.metrics.hardStopCases,
    recovered.metrics.missingDeliverables, recovered.metrics.passed], [2, 1, 0, 1]);
  await task.tools[1].invoke({ shipment: task.active[0].shipment });
  const repeated = stageReport('multi', { ...result, ...task.score(result.finalText) }, []);
  assert.deepEqual([repeated.metrics.extra, repeated.metrics.delivered, repeated.metrics.passed], [1, 1, 0]);
});
