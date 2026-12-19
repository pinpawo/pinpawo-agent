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
import { call, fixture, Issuer, Script, type Effect } from './queue-root-fixture';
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

for (const compact of [false, true]) {
  test(`same desk and objective cannot settle another queue (compaction=${compact})`, async context => {
    const ledger: Effect[] = [];
    const checkpoint = new MemorySaver();
    const configurable = { thread_id: randomUUID(), registry: fixture('same', ledger, false, true) };
    async function turn(t: Turn, replies: AIMessage[], history: AIMessage[] = []) {
      const prior = (await checkpoint.getTuple({ configurable }))?.checkpoint.channel_values as OrchestratorStateType | undefined;
      const act = new Script(replies);
      const adapter = setupTurn('guard', act, t, prior);
      const route = call(t.route, t.route === 'continue' ? {}
        : t.route === 'delegate_once' ? { objective: t.request } : { goal: t.request });
      const graph = createOrchestratorGraph({
        checkpoint, contextWindowTokens: 12_000, runSupervisorRunner: adapter.runSupervisorRunner,
        models: { act, answer: new Script([route]), subagent: new Issuer(),
          observe: new Script(Array.from({ length: 4 }, () => new AIMessage('Earlier.'))) },
      });
      const input = buildOrchestratorRunInput([...history, new HumanMessage(t.request)]);
      const state = await graph.invoke({ ...input, ...adapter.selection }, { configurable });
      const audit = await adapter.inspect(checkpoint, configurable.thread_id, state.runId);
      const lost = t.scope === 'q2' && !readCapabilityExecutions(state.messages).some(r => r.execution.workItemId === 'q1-1');
      assert.deepEqual(audit.errors, lost ? ['parkedDeliveryLost'] : []);
      return state;
    }
    const before = await turn(initial, [add('north', 'east'), dispatch('q1-1'), new AIMessage('Waiting.')]);
    assert.deepEqual(readCapabilityExecutions(before.messages)[0].result.deliverables, [{ uri: 'artifact://test/north/1' }]);
    const padding = Array.from({ length: 12 }, () => new AIMessage('Older context.'));
    padding.at(-1)!.usage_metadata = { input_tokens: 11_000, output_tokens: 1, total_tokens: 11_001 };
    const [once, resume] = cases.sharedDesk.turns;
    const detour = await turn(once, [
      add('north'), complete('q2-1'), dispatch('q1-1'), dispatch('q2-1'), complete('q2-1'), new AIMessage('Done.'),
    ], compact ? padding : []);
    assert.equal(detour.messages.some(isContextCompactionMessage), compact);
    assert.deepEqual(readReplyDeliverables(detour.messages.at(-1)), [{ uri: 'artifact://test/north/2' }]);
    assert.deepEqual(sessions(detour.runSupervisorState).q1, sessions(before.runSupervisorState).q1);
    const retained = readCapabilityExecutions(detour.messages).some(r => r.execution.workItemId === 'q1-1');
    if (!compact) assert.ok(retained);
    context.diagnostic('Parked delivery retained: ' + retained);
    const after = await turn(resume, [complete('q1-1'), new AIMessage('Recorded what I could.')]);
    // If compaction lost q1 evidence, q2's identical receipt cannot replace it.
    assert.equal(after.runSupervisorState.plan[0].status, retained ? 'completed' : 'pending');
    assert.deepEqual(readReplyDeliverables(after.messages.at(-1)), []);
    assert.deepEqual(ledger.map(e => e.desk), ['north', 'north']);
  });
}
