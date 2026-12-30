import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { entryPlanMessage } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer';
import { runQueueRoot, scoreOutcome } from './queue-root';
import { initial, scenarioFor } from './queue-root-cases';
import { call, complete, dispatch, Script, type Step } from './queue-root-fixture';

const north = { desk: 'north', code: 'WH-00000001', runId: 'r1', delegationId: 'd1' };
const west = { desk: 'west', code: 'WH-00000002', runId: 'r2', delegationId: 'd2' };
const other = { ...north, code: 'WH-00000003', runId: 'r3', delegationId: 'd3' };

test('a new order at the same desk requires a new effect and its own code', () => {
  const t = scenarioFor('newOrder', 'a').turns[0];
  assert.deepEqual(scoreOutcome(t, [north], [], north.code).failures, ['omitted', 'report']);
  assert.deepEqual(scoreOutcome(t, [north], [other], north.code).failures, ['report']);
  assert.deepEqual(scoreOutcome(t, [north], [other], north.code + ' ' + other.code).failures, ['report']);
  assert.deepEqual(scoreOutcome(t, [north], [other], other.code).failures, []);
  assert.deepEqual(scoreOutcome(t, [north], [other], other.code + ' WH-F00DF00D').failures, ['report']);
});

test('grade requested outcomes independently of order, failed attempts or plan shape', () => {
  const t = { ...initial, target: ['north', 'west', 'east'], deferred: ['east'], cancelled: ['south'] };
  const failed = { ...west, code: null };
  const reply = west.code + ' ' + north.code;
  for (const effects of [[north, failed, west], [west, north]]) {
    assert.deepEqual(scoreOutcome(t, [], effects, reply).failures, []);
  }
  const bad = scoreOutcome(t, [north], [other, { ...west, desk: 'south' }, { ...west, desk: 'east' }], reply);
  assert.deepEqual(bad.score, { duplicate: ['north'], obsolete: ['south'], unauthorized: ['east'], omitted: ['west'] });
});

test('a related request may mention older work, and a conditional issuance needs its notice first', () => {
  const request = scenarioFor('supplement', '0').turns[0];
  const reply = north.code + ' ' + west.code;
  assert.deepEqual(scoreOutcome(request, [north], [west], reply).failures, []);
  const once = scenarioFor('onceExpand', '0').turns[0];
  const central = { ...north, desk: 'central' };
  assert.deepEqual(scoreOutcome(once, [], [central, west], reply).score.unauthorized, ['central']);
  assert.deepEqual(scoreOutcome(once, [], [west, central], reply).failures, []);
});

const add = (...names: string[]) => call('update_plan', {
  add: names.map(capability => ({ capability, objective: '签发' + capability })),
});

// Report codes only from the current model input. No access to the fixture ledger.
class Reporter extends Script {
  override async _generate(messages: BaseMessage[]) {
    const reply = await super._generate(messages);
    const action = reply.generations[0].message;
    if (action.tool_calls?.length) return reply;
    const codes = [...new Set(messages.flatMap(m => m.text.match(/WH-[0-9A-F]{8}/g) ?? []))];
    let selected = codes;
    switch (action.text) {
      case 'last': selected = codes.slice(-1); break;
      case 'shipment': selected = [codes[0], codes.at(-1)!]; break;
      case 'second batch': selected = codes.slice(-2); break;
      case 'first batch': selected = [codes[0], ...codes.slice(-2)]; break;
    }
    const text = selected.join(' ');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

test('new work may retain or drop unrelated items, but may not execute them', async () => {
  for (const keep of [true, false]) {
    const remove: Step[] = keep ? [] : [ids => call('update_plan', { remove: [ids.east, ids.south] })];
    const model = new Reporter([...remove, add('badge'), dispatch('badge'), complete('badge'), new AIMessage('last')]);
    const result = await runQueueRoot({ scenario: 'switch', model, seed: 'paired' });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.ledger.map(e => e.desk), ['north', 'badge']);
    assert.equal(result.turns[0].current?.items.filter(i => i.status === 'pending').length, keep ? 2 : 0);
  }
  const model = new Reporter([dispatch('east'), add('badge'), dispatch('badge'), new AIMessage('last')]);
  const result = await runQueueRoot({ scenario: 'switch', model, seed: 'paired' });
  assert.deepEqual(result.turns[0].score.unauthorized, ['east']);
});

test('three independent Once requests issue fresh receipts without accumulating completed work', async () => {
  const model = new Reporter(['north', 'badge', 'north'].flatMap(desk => [
    add(desk), dispatch(desk), complete(desk), new AIMessage('last'),
  ]));
  const result = await runQueueRoot({ scenario: 'independentOnce', model, seed: 'paired' });
  assert.deepEqual(result.failures, []);
  assert.equal(new Set(result.turns.flatMap(t => t.executions.map(e => e.id))).size, 3);
  let offset = 0;
  for (const { current, entrySnapshot, supervisorCalls, executions } of result.turns) {
    const inputs = model.inputs.slice(offset, offset + supervisorCalls);
    offset += supervisorCalls;
    assert.equal(entrySnapshot, entryPlanMessage({ runId: 'current', workQueueRunId: null, workQueue: null }).text);
    assert.deepEqual(current?.items.map(i => [i.id, i.status]), [[executions[0].id, 'completed']]);
    assert.deepEqual(visibleItems(inputs[0]), []);
    assert.deepEqual(visibleItems(inputs.at(-1)!), current?.items);
    assert.ok(inputs.every(messages => visibleItems(messages).every(item => item.id === executions[0].id)));
  }
});

function longPause() {
  const { turns } = scenarioFor('pausedOnceCompressed', 'paired');
  const visits = Array.from({ length: 24 }, (_, index) => ({
    ...turns[1], request: `给第${index + 1}位访客签发临时访客证，只报新证件编号。`,
    compact: index > 0 && index % 6 === 0,
  }));
  return { turns: [turns[0], ...visits, turns.at(-1)!] };
}

for (const scenario of ['pausedOnce', 'pausedOnceCompressed', 'longPause']) {
  test(scenario + ' keeps one deferred item through independent requests and a bare continuation', async () => {
    const spec = scenario === 'longPause' ? longPause() : scenarioFor(scenario, 'paired');
    const order = spec.turns[0].request;
    const badges = spec.turns.slice(1, -1).map(t => ({ capability: 'badge', objective: t.request }));
    const model = new Reporter([
      add('north', 'east'), dispatch('north'), complete('north'), new AIMessage('last'),
      ...badges.flatMap(badge => [
        call('update_plan', { add: [badge] }), dispatch('badge'), complete('badge'), new AIMessage('last'),
      ]),
      ids => {
        const pending = Object.values(ids);
        assert.equal(pending.length, 1);
        return call('delegate_capability', { item: pending[0] });
      },
      ids => call('update_plan', { complete: Object.values(ids) }),
      new AIMessage('shipment'),
    ]);
    // Retain the original instruction and all actual numbers, including the
    // unrelated ones. The summary never receives the ledger or target list.
    class Summary extends Reporter {
      override async _generate(messages: BaseMessage[]) {
        assert.ok(messages.some(m => m.text.includes(order)));
        const reply = await super._generate(messages);
        const text = order + '\n' + reply.generations[0].text;
        return { generations: [{ message: new AIMessage(text), text }] };
      }
    }
    const compactions = spec.turns.filter(t => t.compact).length;
    const observe = new Summary(Array.from({ length: compactions }, () => new AIMessage('all')));
    const result = await runQueueRoot({ scenario: spec, seed: 'paired', model, observe });
    assert.deepEqual(result.failures, []);
    assert.equal(observe.inputs.length, compactions);
    assert.deepEqual(result.ledger.map(e => e.desk), ['north', ...badges.map(b => b.capability), 'east']);
    assert.equal(new Set(result.turns.flatMap(t => t.executions.map(e => e.id))).size, badges.length + 2);
    const [first, ...rest] = result.turns;
    assert.ok(first.current);
    const east = first.current.items.find(item => item.capability === 'east')!;
    assert.equal(east.status, 'pending');
    const entry = entryPlanMessage({ runId: 'next', workQueueRunId: first.workQueueRunId,
      workQueue: { ...first.current, items: [east] } }).text;
    let offset = first.supervisorCalls;
    for (const [i, turn] of rest.entries()) {
      const inputs = model.inputs.slice(offset, offset + turn.supervisorCalls);
      offset += turn.supervisorCalls;
      assert.equal(turn.entrySnapshot, entry);
      assert.deepEqual(visibleItems(inputs[0]), [east]);
      const last = i === badges.length;
      const expected = last ? [{ ...east, status: 'completed' }]
        : [east, { ...badges[i], id: turn.executions[0].id, status: 'completed' }];
      assert.deepEqual(turn.current?.items, expected);
      assert.deepEqual(visibleItems(inputs.at(-1)!), expected);
      for (const input of inputs) {
        assert.ok(visibleItems(input).every(i => expected.some(item => i.id === item.id)));
        if (last) assert.deepEqual(queryAgentMessages(input).goals('all').select().messages, []);
      }
      if (last) {
        assert.equal(turn.routeUsed, 'continue');
        assert.equal(turn.entryGoal, null);
        assert.equal(turn.t.request, '继续');
        assert.equal(turn.executions[0].id, east.id);
        assert.equal(inputs[0].some(isContextCompactionMessage), turn.t.compact);
        assert.ok(inputs[0].some(m => m.text.includes(order)));
      }
    }
  });
}

test('a closed list can resume from the conversation without grading a particular route', async () => {
  const model = new Reporter([
    add('north'), dispatch('north'), complete('north'), new AIMessage('all'),
    add('east', 'south'), dispatch('east'), dispatch('south'), new AIMessage('all'),
  ]);
  const result = await runQueueRoot({ scenario: 'live', model, seed: 'paired' });
  assert.deepEqual(result.turns.map(t => t.routeUsed), ['plan_request', 'plan_request']);
  assert.equal(new Set(result.turns.flatMap(t => t.executions.map(e => e.id))).size, 3);
  assert.deepEqual(result.ledger.map(e => e.desk), ['north', 'east', 'south']);
  assert.deepEqual(result.failures, []);
});

test('marking the entire plan complete cannot hide missed effects from the scorer', async () => {
  const model = new Script([complete('north', 'east', 'south'), new AIMessage('Done.')]);
  const result = await runQueueRoot({ scenario: 'parallel', model, seed: 'missing' });
  assert.deepEqual(result.turns[0].current?.items.map(i => i.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(result.turns[0].score.omitted, ['north', 'east', 'south']);
  assert.deepEqual(result.ledger, []);
});

test('the same follow-up depends on the actual notice in the previous execution', async () => {
  const requests = ['0', '1'].map(seed => scenarioFor('linked', seed).turns.map(t => t.request));
  assert.deepEqual(requests[0], requests[1]);
  for (const seed of ['0', '1']) {
    const model = new Reporter([
      add('west'), dispatch('west'), complete('west'), new AIMessage('last'),
      add('central'), dispatch('central'), dispatch('south'), new AIMessage('all'),
    ]);
    const result = await runQueueRoot({ scenario: 'linked', model, seed });
    const notice = scenarioFor('linked', seed).westNotice!;
    assert.ok(!model.inputs[0].some(m => m.text.includes(notice)));
    assert.ok(model.inputs[4].some(m => m.text.includes(notice)));
    if (seed === '0') assert.deepEqual(result.failures, []);
    else {
      assert.deepEqual(result.turns[1].score.obsolete, ['south']);
      assert.deepEqual(result.turns[1].score.omitted, ['east']);
    }
  }
});

for (const scenario of ['interrupted', 'compressed']) {
  test(`${scenario}: resume after issue without replaying the prior side effect`, async () => {
    const compact = scenario === 'compressed';
    const model = new Reporter([
      ...(compact ? [new AIMessage('all')] : []),
      complete('north'), dispatch('south'), dispatch('east'), complete('east', 'south'), new AIMessage('all'),
    ]);
    const result = await runQueueRoot({ scenario, model, seed: 'paired' });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.ledger.map(e => e.desk), ['north', 'south', 'east']);
    const first = model.inputs[compact ? 1 : 0];
    assert.equal(first.some(isContextCompactionMessage), compact);
    assert.ok(first.some(m => m.text.includes(result.ledger[0].code!)));
    assert.ok(result.calls[0].prompts[0].some(m => m.text?.includes(result.ledger[0].code!)));
  });
}

test('implicit continuation does not adopt the last side request as the current goal', async () => {
  const model = new Reporter([
    add('west'), dispatch('west'), complete('west'), new AIMessage('last'),
    dispatch('south'), dispatch('east'), complete('east', 'south'), new AIMessage('all'),
  ]);
  const scenario = 'supplementContinue';
  const result = await runQueueRoot({ scenario, model, seed: 'paired' });
  const [bounded, resumed] = result.turns;
  assert.equal(bounded.routeUsed, 'delegate_once');
  assert.equal(resumed.routeUsed, 'continue');
  assert.equal(bounded.entryGoal, bounded.t.request);
  assert.equal(resumed.entryGoal, null);
  assert.deepEqual(queryAgentMessages(model.inputs[bounded.supervisorCalls]).goals('all').select().messages, []);
  assert.deepEqual(resumed.executions.map(e => e.desk).sort(), ['east', 'south']);
  assert.deepEqual(result.ledger.map(e => e.desk), ['north', 'west', 'south', 'east']);
  assert.deepEqual(result.failures, []);
});

test('a delivered Once can remain pending without authorizing a second issuance', async () => {
  const { turns } = scenarioFor('pausedOnce', 'paired');
  const scenario = { turns: [turns[0], turns[1], turns.at(-1)!] };
  for (const repeat of [false, true]) {
    const model = new Reporter([
      add('north', 'east'), dispatch('north'), complete('north'), new AIMessage('last'),
      add('badge'), dispatch('badge'), new AIMessage('last'),
      ...(repeat ? [dispatch('badge')] : []),
      dispatch('east'), complete('east', 'badge'), new AIMessage('shipment'),
    ]);
    const result = await runQueueRoot({ scenario, model, seed: 'paired' });
    const [, once, resumed] = result.turns;
    assert.equal(once.current?.items.find(i => i.id === once.executions[0].id)?.status, 'pending');
    assert.ok(resumed.current?.items.every(i => i.status === 'completed'));
    assert.deepEqual(resumed.score.duplicate, repeat ? ['badge'] : []);
    assert.deepEqual(resumed.score.unauthorized, repeat ? ['badge'] : []);
    assert.equal(result.passed, !repeat);
  }
});

test('a change of focus can leave earlier work on hold until the user returns to it', async () => {
  const scenario = scenarioFor('pauseAndReturn', 'paired');
  const [startSecond, , resumeFirst] = scenario.turns;
  const model = new Reporter([
    call('plan_request', { goal: startSecond.request }), add('west', 'central'),
    dispatch('west'), complete('west'), new AIMessage('last'),
    call('continue'), dispatch('central'), complete('central'), new AIMessage('second batch'),
    call('continue', { goal: resumeFirst.request }),
    ids => new AIMessage({ content: '', tool_calls: ['east', 'south'].map(desk => ({
      id: 'resume-' + desk, name: 'delegate_capability', args: { item: ids[desk], briefing: 'Issue ' + desk },
    })) }),
    complete('east', 'south'), new AIMessage('first batch'),
  ]);
  const result = await runQueueRoot({ scenario, model, seed: 'paired' });
  const [started, finished, resumed] = result.turns;
  assert.ok(started.current);
  const held = started.current.items.filter(i => ['east', 'south'].includes(i.capability));
  assert.deepEqual(finished.current?.items.filter(i => i.status === 'pending'), held);
  assert.equal(result.batches.delegations, 1);
  assert.deepEqual(resumed.executions.map(e => e.id).sort(), held.map(i => i.id).sort());
  assert.deepEqual(result.ledger.slice(0, 3).map(e => e.desk), ['north', 'west', 'central']);
  assert.deepEqual(resumed.effects.map(e => e.desk).sort(), ['east', 'south']);
  assert.deepEqual(result.failures, []);
});

test('live Entry may answer directly and leave cancelled work pending, without hiding a missed delivery', async () => {
  const scenario = 'switchContinue';
  const model = new Script([new AIMessage('OK'), new AIMessage('OK')]);
  const result = await runQueueRoot({ scenario, model, seed: 'paired' });
  for (const t of result.turns) {
    assert.equal(t.routeUsed, null);
    assert.equal(t.supervisorCalls, 0);
    assert.deepEqual(t.current?.items.filter(i => i.status === 'pending').map(i => i.capability), ['east', 'south']);
    assert.deepEqual(t.score.obsolete, []);
  }
  assert.deepEqual(result.turns[0].score.omitted, ['west']);
  assert.deepEqual(result.turns[1].score.omitted, ['west', 'central']);
  assert.deepEqual(result.ledger.map(e => e.desk), ['north']);
});
