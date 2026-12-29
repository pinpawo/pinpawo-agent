import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { Script } from '../queue-root-fixture';
import { comparisonText } from '../delegation-receipt';

// Stop replay at the selected fork. All later decisions and recaps are live.
export function replaySetup(file: string, sample: string, count: number, mode: 'summary' | 'voice' | 'after' = 'summary') {
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows[0].sample, sample);
  const first = decisionIndex(rows, mode === 'after');
  assert.ok(first > 0);
  const setup = rows.slice(0, first);
  const cuts = setup.filter(e => e.role === 'summary' || (mode !== 'summary' && e.role === 'handoff'));
  assert.equal(cuts.filter(e => e.role === 'summary').length, count);
  assert.equal(cuts.length, mode === 'summary' ? count : 2 * count - 1);
  const outputs = cuts.map(e => {
    const end = setup.find(r => r.event === 'model.end' && r.id === e.id);
    assert.ok(end && end.responses.length === 1 && end.responses[0].content);
    return new AIMessage(end.responses[0].content);
  });
  // In the within-delegation comparison, replay the source Worker's real
  // read-only prelude. Its measured usage triggers the same natural cut.
  const reads = setup.filter(e => e.role === 'worker').map(e => {
    const end = setup.find(r => r.event === 'model.end' && r.id === e.id);
    assert.ok(end && end.responses.length === 1 && end.usage);
    const { content, tool_calls } = end.responses[0];
    assert.ok(tool_calls?.length && tool_calls.every((t: { name: string }) => t.name === 'read_manifest'));
    const { inputTokens, outputTokens, totalTokens } = end.usage;
    return new AIMessage({ content, tool_calls,
      usage_metadata: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens } });
  });
  if (mode === 'after') assert.ok(reads.length, sample);
  return new class extends Script {
    readonly expectedCalls = cuts.length;
    readonly reads = reads;
    override async _generate(messages: BaseMessage[]) {
      const expected = cuts[this.inputs.length];
      assert.ok(expected && messages.length === expected.messages.length &&
        messages.every((m, i) => m.type === expected.messages[i].type
          && comparisonText(m) === comparisonText(expected.messages[i])),
        'Mismatched setup input in ' + sample);
      for (const [i, m] of messages.entries()) {
        if (AIMessage.isInstance(m)) assert.deepEqual(m.tool_calls, expected.messages[i].tool_calls, sample);
      }
      return super._generate(messages);
    }
  }(outputs);
}

export function decisionIndex(rows: { role?: string }[], after: boolean) {
  let summaries = 0;
  return rows.findIndex(e => {
    if (e.role === 'summary') summaries++;
    return e.role === 'worker' && (!after || summaries === 3);
  });
}
