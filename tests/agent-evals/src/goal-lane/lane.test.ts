import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { install } from './overlay';
import { scenarios } from './cases';

// Exercise both experimental imports in separate processes, just like live runs.
if (process.argv[2] === '--probe') {
  const arm = process.argv[3];
  if (arm !== 'A') install(arm === 'C');
  const { AIMessage } = await import('@langchain/core/messages');
  const { queryAgentMessages, getAgentMessageLane } = await import('../../../../packages/pet-agent/src/agent/messages');
  const { call, dispatch, Script, Issuer } = await import('../queue-root-fixture');
  const { runCase } = await import('../current-work/trial');
  const { pairedModels } = await import('./paired');
  const { observeTurn } = await import('./observe');
  const { lastGoal } = await import('./lane');

  for (const name of ['chain', 'extra', 'revise']) {
    const desk = name === 'chain' ? 'south' : name === 'revise' ? 'west' : 'east';
    const models = pairedModels(name, new Script([
      ...(name === 'revise' ? [call('update_plan', { add: [{ capability: desk, objective: 'replace' }] })] : []),
      dispatch(desk), new AIMessage('end'),
    ]));
    // First route fails (no saved work). Only the accepted retry can publish.
    models.setup.answer = new Script([call('continue', { goal: 'invalid' }),
      call('plan_request', { goal: scenarios[name][0].request }),
      name === 'chain' ? call('continue') : name === 'extra'
        ? call('delegate_once', { objective: 'west-only' }) : new AIMessage('OK')]);
    models.final.subagent = new Issuer();
    const turns: ReturnType<typeof observeTurn>[] = [];
    const result = await runCase(scenarios[name], 'compact', 'probe', models, (state, calls) => {
      turns.push(observeTurn(state, calls));
      const main = queryAgentMessages(state.messages).main().select().messages;
      assert.ok(main.every(m => getAgentMessageLane(m) !== 'goal'));
      if (arm !== 'A') assert.equal(lastGoal(state.messages, state.runId), turns.at(-1)!.explicit);
    });
    const last = turns[2];
    const latest = name === 'extra' ? 'west-only' : scenarios[name][0].request;
    assert.equal(last.latest, arm === 'A' ? null : latest);
    assert.equal(last.count, arm === 'A' ? 0 : name === 'extra' ? 2 : 1);
    assert.equal(result.turns[2].resolvedRequest, arm === 'C' ? latest : '继续');
    assert.deepEqual(result.turns[2].issued.map(t => t.desk), [desk]);
    assert.equal(result.turns[2].summaries.length, 1);
    for (const [index, turn] of turns.entries()) {
      const written = arm !== 'A' && Boolean(turn.explicit);
      assert.equal(turn.written, Number(written));
      for (const view of turn.views) {
        const supervisor = view.stage.startsWith('supervisor');
        const selected = supervisor && (written || arm === 'C');
        assert.equal(view.goals, Number(selected));
        if (selected) {
          assert.equal(view.origin, written ? 'current' : 'previous');
          assert.ok(view.matched);
        }
        if (view.stage === 'capability') {
          assert.equal(view.briefings, 1);
          assert.ok(view.workerMatched);
        }
      }
      if (index === 2) assert.ok(turn.views.some(v => v.stage === 'supervisor-boundary'));
    }
  }
} else {
  for (const arm of ['A', 'B', 'C']) {
    test(arm + ' preserves goal ownership through retries, a temporary objective and compaction', () => {
      execFileSync(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--probe', arm],
        { timeout: 60_000 });
    });
  }
}
