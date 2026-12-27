import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { createAgent } from 'langchain';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { materializeDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { Script } from '../queue-root-fixture';
import { SUBAGENT_GOVERNING_PROMPT } from './worker-baseline';
import { boundaryArms, finishArms, historyView, replayView, roleArms, upstreamArms, viewArm } from './worker-view';
import { composeSystemPrompt as compose, createSystemPromptMiddleware } from './worker-view-adapter';

function context() {
  const call = (id: string, name: string) => new AIMessage({ id, content: '', tool_calls: [{ id, name, args: {} }] });
  const dispatch = call('prior', 'delegate_capability');
  const delivery = { scope: { delegationId: 'prior' }, text: 'completed part one' };
  const receipt = new ToolMessage({ id: 'published', tool_call_id: dispatch.id!, name: 'delegate_capability',
    content: JSON.stringify({ delivery }) });
  const snapshot = setAgentMessageMetadata(new HumanMessage({ id: 'snapshot', content: 'earlier work' }),
    { source: 'worker_summary', synthetic: true });
  const copy = (delegationId: string) => setAgentMessageMetadata(new AIMessage(delivery.text), { delegationId });
  const duplicate = copy('prior');
  const other = copy('different');
  const read = call('read', 'read_manifest');
  const raw = new ToolMessage({ id: 'raw', tool_call_id: read.id!, name: 'read_manifest', content: 'evidence' });
  const task = materializeDelegation({ task: 'part two', briefing: 'finish' });
  const current = copy('prior');
  return { dispatch, receipt, pending: call('pending', 'delegate_capability'), snapshot, duplicate, other, read, raw,
    task, current, history: [dispatch, receipt, snapshot, duplicate, other, read, raw, task, current] };
}

test('the two factors are independent and retain the capability, task, evidence and current work', () => {
  const { history, duplicate, snapshot, other, task, current, read, raw } = context();
  const capability = '\n' + crypto.randomUUID();
  const messages = [new SystemMessage(SUBAGENT_GOVERNING_PROMPT + capability), ...history];
  const before = structuredClone(messages);
  const [a, b, c, d] = (['A', 'B', 'C', 'D'] as const).map(arm => replayView(messages, arm));
  assert.deepEqual(a, messages);
  assert.deepEqual(b.slice(1), a.slice(1));
  assert.deepEqual(c.slice(1), d.slice(1));
  assert.equal(c[0], a[0]);
  assert.equal(d[0].text, b[0].text);
  assert.ok(b[0].text.length < a[0].text.length && b[0].text.endsWith(capability));
  assert.equal(d.includes(duplicate), false);
  assert.ok(d.find(m => m.id === snapshot.id)?.text.includes(snapshot.text));
  assert.deepEqual(d.slice(-5), [other, read, raw, task, current]);
  assert.ok(historyView([duplicate, task], 'D', history).includes(duplicate));
  assert.deepEqual(structuredClone(messages), before);
});

test('the results-only diagnostic drops an open dispatch and retains the paired result and raw evidence', () => {
  const { dispatch, receipt, pending, read, raw, task } = context();
  const messages = [dispatch, receipt, pending, read, raw, task];
  const [projection, ...rest] = historyView(messages, 'D-results');
  assert.ok(AIMessage.isInstance(projection));
  assert.equal(projection.id, receipt.id);
  assert.ok(projection.text.includes(receipt.text));
  assert.deepEqual(rest, [read, raw, task]);
  assert.throws(() => historyView([receipt, task], 'D-results'));
});

test('role comparisons preserve every message after the system and use the same role in Root and replay', async () => {
  const { history } = context();
  const data = crypto.randomUUID();
  const messages = [new SystemMessage(SUBAGENT_GOVERNING_PROMPT + '\n\n' + data), ...history];
  const variants = new Set([...roleArms, ...boundaryArms, ...finishArms, ...upstreamArms]);
  await Promise.all([...variants].map(arm => viewArm.run(arm, async () => {
    await Promise.resolve();
    const [system, ...visible] = replayView(messages, arm);
    assert.deepEqual(visible, history);
    assert.ok(system.text.endsWith(data));
    const sections = [
      { id: 'capability', content: data },
      { id: 'framework:governing', content: crypto.randomUUID() },
    ];
    const role = compose(new SystemMessage(''), {}, sections);
    assert.equal(role.text, system.text);
    const model = new Script([new AIMessage('done')]);
    const agent = createAgent({ model, tools: [], middleware: [createSystemPromptMiddleware(sections)] });
    await agent.invoke({ messages: [new HumanMessage('start')] });
    assert.equal(model.inputs[0][0].text, system.text);
  })));
  assert.equal(viewArm.getStore(), undefined);
});
