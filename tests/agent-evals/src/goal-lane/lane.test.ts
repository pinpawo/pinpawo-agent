import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { queryAgentMessages, getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { call, dispatch, Script, Issuer } from '../queue-root-fixture';
import { runCase } from '../current-work/trial';
import { scenarios } from './cases';
import { pairedModels } from './paired';
import { checkViews, observeTurn } from './observe';

for (const name of ['chain', 'extra', 'revise']) {
  test(name + ' exposes only accepted goals through compaction and bare continuation', async () => {
    const desk = name === 'chain' ? 'south' : name === 'revise' ? 'west' : 'east';
    const models = pairedModels(name, new Script([
      ...(name === 'revise' ? [call('update_plan', { add: [{ capability: desk, objective: 'replace' }] })] : []),
      dispatch(desk), new AIMessage('end'),
    ]));
    models.final.subagent = new Issuer();
    const turns: ReturnType<typeof observeTurn>[] = [];
    const result = await runCase(scenarios[name], 'compact', 'probe', models, (state, calls) => {
      turns.push(observeTurn(state, calls));
      const main = queryAgentMessages(state.messages).main().select().messages;
      assert.ok(main.every(m => getAgentMessageLane(m) !== 'goal'));
    });
    const last = turns[2];
    if (name === 'revise') assert.equal(result.turns[1].resolvedRequest, null);
    assert.equal(last.count, name === 'extra' ? 2 : 1);
    assert.equal(last.latest, name === 'extra' ? turns[1].explicit : scenarios[name][0].request);
    assert.equal(result.turns[2].resolvedRequest, last.latest);
    assert.deepEqual(result.turns[2].issued.map(t => t.desk), [desk]);
    assert.equal(result.turns[2].summaries.length, 1);
    assert.ok(last.views.some(v => v.stage === 'supervisor-boundary'));
    assert.ok(last.views.some(v => v.stage === 'capability'));
    turns.forEach(checkViews);
  });
}
