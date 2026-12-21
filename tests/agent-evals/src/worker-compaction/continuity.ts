import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { Script } from '../queue-root-fixture';

// Match the first cut, the cross-delegation refresh and any scripted cuts.
// A paired Worker never gets the other Worker's decisions or later recaps.
export function replaySetup(file: string, sample: string, count: number) {
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows[0].sample, sample);
  const first = rows.findIndex(e => e.role === 'worker');
  assert.ok(first > 0);
  const setup = rows.slice(0, first);
  const cuts = setup.filter(e => e.role === 'summary');
  assert.equal(cuts.length, count);
  const outputs = cuts.map(e => {
    const end = setup.find(r => r.event === 'model.end' && r.id === e.id);
    assert.ok(end && end.responses.length === 1 && end.responses[0].content);
    return new AIMessage(end.responses[0].content);
  });
  return new class extends Script {
    override async _generate(messages: BaseMessage[]) {
      const expected = cuts[this.inputs.length];
      assert.ok(expected && messages.length === 1 && expected.messages.length === 1 &&
        messages[0].text === expected.messages[0].content, 'Mismatched setup summary in ' + sample);
      return super._generate(messages);
    }
  }(outputs);
}
