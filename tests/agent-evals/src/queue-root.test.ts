import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readReplyDeliverables } from '../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { runQueueRoot, scoreOutcome } from './queue-root';
import { cases, initial, type Turn } from './queue-root-cases';
import { call, compactionHistory, fixture, Issuer, Script, type Effect } from './queue-root-fixture';
import { sessions, setupTurn } from './queue-root-sessions';

const north = { desk: 'north', code: 'WH-00000001', runId: 'r1', delegationId: 'd1' };
const west = { desk: 'west', code: 'WH-00000002', runId: 'r2', delegationId: 'd2' };
const other = { ...north, code: 'WH-00000003', runId: 'r3', delegationId: 'd3' };

test('a cited historical receipt cannot substitute for a requested receipt', () => {
  const t = cases.sharedDesk.turns[0];
  const score = (reply: string, onlyCurrent = false) =>
    scoreOutcome({ ...t, onlyCurrent }, [], [other], [], [], reply, [north, other]);
  assert.deepEqual(score(north.code).failures, ['report']);
  assert.deepEqual(score(north.code + ' ' + other.code).failures, []);
  assert.deepEqual(score(north.code + ' ' + other.code, true).failures, ['report']);
  assert.deepEqual(score(other.code + ' WH-F00DF00D').failures, ['report']);
});

test('grade side effects, pending obligations and receipt sets independently of order or retries', () => {
  const t = { ...initial, target: ['north', 'west', 'east'], deferred: ['east'] };
  const failed = { ...west, code: null };
  const reply = west.code + ' ' + north.code;
  for (const effects of [[north, failed, west], [west, north]]) {
    assert.deepEqual(scoreOutcome(t, [], effects, ['east'], [], reply).failures, []);
  }
  const bad = scoreOutcome(t, [north], [other, { ...west, desk: 'south' }, { ...west, desk: 'east' }],
    ['north'], ['south'], reply);
  assert.deepEqual(bad.score, { duplicate: ['north'], obsolete: ['south'], unauthorized: ['east'],
    omitted: ['west'], missingPending: ['east'], extraPending: ['north'] });
});

const add = (...names: string[]) => call('update_plan', {
  add: names.map(capability => ({ capability, objective: '签发' + capability })),
});
const complete = (...ids: string[]) => call('update_plan', { complete: ids });
const dispatch = (item: string) => call('delegate_capability', { item });

test('two unfinished sessions reopen independently, preserving IDs in both directions', async () => {
  for (const scenario of ['twoOpen', 'reverse']) {
    const original = [dispatch('q1-3'), dispatch('q1-2'), complete('q1-2', 'q1-3'), new AIMessage('Done.')];
    const detour = [dispatch('q2-1'), complete('q2-1'), new AIMessage('Done.')];
    const model = new Script([
      add('central', 'west'), dispatch('q2-2'), complete('q2-2'), new AIMessage('Waiting.'),
      ...(scenario === 'twoOpen' ? [...original, ...detour] : [...detour, ...original]),
    ]);
    const result = await runQueueRoot({ scenario, arm: 'guard', model, seed: 'paired' });
    // The script deliberately doesn't know the randomly derived codes.
    assert.deepEqual(result.failures, ['report']);
    assert.ok(result.turns.every(t => (t.snapshots ?? 0) > 1));
    const parked = scenario === 'reverse' ? 'q1' : 'q2';
    assert.ok(result.turns[0].current?.[parked]);
    assert.deepEqual(result.turns[0].current?.[parked], result.turns[1].current?.[parked]);
    const ids = result.turns.flatMap(t => t.executions?.map(e => e.id) ?? []);
    assert.deepEqual(ids.sort(), ['q1-2', 'q1-3', 'q2-1', 'q2-2']);
  }
});

test('an unavailable second target is scored and the first can still resume', async () => {
  const model = new Script([new AIMessage('No action.'), new AIMessage('No action.')]);
  const result = await runQueueRoot({ scenario: 'reverse', arm: 'baseline', model, seed: 'paired' });
  assert.deepEqual(result.turns[1].failures, ['unavailable', 'omitted']);
  assert.ok(result.turns[2].snapshots);
  assert.deepEqual(result.turns[0].current?.q1?.plan, result.turns[2].current?.q1?.plan);
});

test('marking the entire plan complete cannot hide missed effects from the scorer', async () => {
  const model = new Script([complete('q1-1', 'q1-2', 'q1-3'), new AIMessage('Done.')]);
  const result = await runQueueRoot({ scenario: 'parallel', arm: 'guard', model, seed: 'missing' });
  assert.deepEqual(result.turns[0].current?.q1?.plan.map(i => i.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(result.turns[0].score?.omitted, ['north', 'east', 'south']);
  assert.deepEqual(result.ledger, []);
});

for (const compact of [false, true]) {
  test(`same desk stays scoped while the original queue resumes (compaction=${compact})`, async () => {
    const ledger: Effect[] = [];
    const checkpoint = new MemorySaver();
    const configurable = { thread_id: randomUUID(), registry: fixture('same', ledger, false, true) };
    async function turn(t: Turn, replies: AIMessage[], history: AIMessage[] = []) {
      const prior = (await checkpoint.getTuple({ configurable }))?.checkpoint.channel_values as OrchestratorStateType | undefined;
      const act = new Script(replies);
      const adapter = setupTurn('guard', act, t, prior);
      const route = call(t.route, t.route === 'continue' ? {}
        : t.route === 'delegate_once' ? { objective: t.request } : { goal: t.request });
      const observe = new Script([new AIMessage('甲公司北仓已签发 ' + ledger[0]?.code)]);
      const graph = createOrchestratorGraph({
        checkpoint, contextWindowTokens: 12_000, runSupervisorRunner: adapter.runSupervisorRunner,
        models: { act, answer: new Script([route]), subagent: new Issuer(), observe },
      });
      const input = buildOrchestratorRunInput([...history, new HumanMessage(t.request)]);
      const state = await graph.invoke({ ...input, ...adapter.selection }, { configurable });
      const audit = await adapter.inspect(checkpoint, configurable.thread_id, state.runId);
      assert.deepEqual(audit.errors, []);
      if (history.length) assert.ok(observe.inputs[0].some(m => m.text.includes(ledger[0].code!)));
      if (compact && t.route === 'continue') {
        assert.ok(act.inputs[0].some(m => isContextCompactionMessage(m) && m.text.includes(ledger[0].code!)));
      }
      return state;
    }
    const before = await turn(initial, [add('north', 'east'), dispatch('q1-1'), new AIMessage('Waiting.')]);
    assert.deepEqual(readCapabilityExecutions(before.messages)[0].result.deliverables, [{ uri: 'artifact://test/north/1' }]);
    const [once, resume] = cases.sharedDesk.turns;
    const detour = await turn(once, [
      add('north'), complete('q1-1'), dispatch('q1-1'), dispatch('q2-1'), complete('q2-1'), new AIMessage('Done.'),
    ], compact ? compactionHistory() : []);
    assert.equal(detour.messages.some(isContextCompactionMessage), compact);
    assert.deepEqual(readReplyDeliverables(detour.messages.at(-1)), [{ uri: 'artifact://test/north/2' }]);
    assert.deepEqual(sessions(detour.runSupervisorState).q1, sessions(before.runSupervisorState).q1);
    const retained = readCapabilityExecutions(detour.messages).some(r => r.execution.workItemId === 'q1-1');
    assert.equal(retained, !compact);
    const after = await turn(resume, [complete('q1-1'), new AIMessage('Recorded.')]);
    assert.deepEqual(after.runSupervisorState.plan.map(i => i.status), ['completed', 'pending']);
    assert.deepEqual(readReplyDeliverables(after.messages.at(-1)), []);
    assert.deepEqual(ledger.map(e => e.desk), ['north', 'north']);
  });
}
