import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  getAgentMessageLane, getAgentMessageRunId, isEntryRoutingMessage, makeToolProtocolSafe, setAgentMessageMetadata,
} from '../../../packages/pet-agent/src/agent/messages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { buildFailedRouteHistory, isolateFailedRoutes } from './message-isolation-history';

const routes = ['continue', 'delegate_once', 'plan_request'] as const;
const objective = '单独查一下南仓上周的入库单，告诉我商品名。';
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: '核对库存文件。', uses: [],
  instructions: defineInstructionDocument({ content: '核对库存文件。' }),
}] });

class Script extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly turns: AIMessage[]) { super({}); }
  _llmType() { return 'message-isolation-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.turns.shift();
    assert.ok(message, 'Unexpected model turn.');
    return { generations: [{ message, text: message.text }] };
  }
}

function call(id: string, name: string, args: Record<string, unknown> = {}) {
  return new AIMessage({ content: '', tool_calls: [{ id, name, args }] });
}

async function replay(history: BaseMessage[], failedAttempt?: string) {
  const answer = new Script([
    ...(failedAttempt ? [call('attempt', failedAttempt)] : []),
    call('once', 'delegate_once', { objective }),
  ]);
  const act = new Script([
    call('submit', 'submit_work', { source: 'independent', capability: 'general', objective }),
    call('dispatch', 'delegate_capability', { briefing: objective }),
    new AIMessage('水杯'),
  ]);
  const subagent = new Script([new AIMessage('水杯')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer, act, subagent } });
  const input = buildOrchestratorRunInput([new HumanMessage(objective)]);
  const output = await graph.invoke({ ...input, messages: [...history, ...input.messages] }, {
    configurable: { thread_id: input.runId, registry },
  });
  assert.equal(output.messages.at(-1)?.text, '水杯');
  assert.equal(act.inputs.length, 3);
  assert.equal(subagent.inputs.length, 1);
  return { root: output.messages, entry: answer.inputs, downstream: [...act.inputs, ...subagent.inputs] };
}

for (const name of routes) {
  test(`failed ${name} followed by a direct answer stays visible only to Entry after isolation`, async () => {
    const { messages } = await buildFailedRouteHistory(name);
    const [human, attempt, receipt, reply] = messages;
    assert.equal(messages.length, 4);
    assert.ok(HumanMessage.isInstance(human) && AIMessage.isInstance(attempt) && ToolMessage.isInstance(receipt));
    assert.ok(AIMessage.isInstance(reply) && reply.text && !reply.tool_calls?.length);
    assert.ok(messages.every(m => m.id && getAgentMessageLane(m) === null));
    assert.equal(receipt.name, name);
    assert.equal(receipt.status, 'error');
    assert.equal(receipt.tool_call_id, attempt.tool_calls?.[0].id);
    assert.equal(getAgentMessageRunId(receipt), null);
    const before = JSON.stringify(messages);
    const isolated = isolateFailedRoutes(messages);
    assert.equal(isolated[0], human);
    assert.equal(isolated[3], reply);
    for (const index of [1, 2]) {
      assert.notEqual(isolated[index], messages[index]);
      assert.ok(isEntryRoutingMessage(isolated[index]));
      assert.equal(getAgentMessageRunId(isolated[index]), getAgentMessageRunId(human));
    }
    assert.ok(ToolMessage.isInstance(isolated[2]) && isolated[2].status === 'error');
    const ids = new Set(messages.map(m => m.id));
    const prior = (input: BaseMessage[]) => input.filter(m => ids.has(m.id));
    const control = await replay(messages);
    const experiment = await replay(isolated);
    for (const { entry, root } of [control, experiment]) {
      assert.equal(entry.length, 1);
      assert.deepEqual(prior(root).map(m => m.id), messages.map(m => m.id));
      assert.deepEqual(prior(entry[0]).map(m => m.id), messages.map(m => m.id));
      assert.deepEqual(prior(entry[0]).map(m => m.content), messages.map(m => m.content));
      assert.deepEqual(makeToolProtocolSafe(entry[0]).removedMessageIds, []);
    }
    for (const batch of control.downstream) assert.deepEqual(prior(batch).map(m => m.id), messages.map(m => m.id));
    for (const batch of experiment.downstream) assert.deepEqual(prior(batch).map(m => m.id), [human.id, reply.id]);
    assert.equal(JSON.stringify(messages), before);
  });
}

test('successful handoff after correction leaves only the successful route in Root', async () => {
  for (const name of [...routes, 'delegate_capability']) {
    const { root, entry, downstream } = await replay([], name);
    assert.equal(entry.length, 2);
    const feedback = entry[1].at(-1);
    assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error');
    assert.equal(feedback.name, name);
    assert.equal(feedback.tool_call_id, 'attempt');
    const pair = root.filter(isEntryRoutingMessage);
    assert.equal(pair.length, 2);
    assert.ok(ToolMessage.isInstance(pair[1]) && pair[1].tool_call_id === 'once' && pair[1].status !== 'error');
    for (const message of [...root, ...downstream.flat()]) {
      if (AIMessage.isInstance(message)) assert.ok(!message.tool_calls?.some(c => c.id === 'attempt'));
      if (ToolMessage.isInstance(message)) assert.notEqual(message.tool_call_id, 'attempt');
    }
  }
});

test('unbound tool feedback stays local even when the retry answers directly', async () => {
  const act = new Script([call('unknown', 'delegate_capability'), new AIMessage('这次没有查到结果。')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act } });
  const input = buildOrchestratorRunInput([new HumanMessage(objective)]);
  const { messages } = await graph.invoke(input, { configurable: { thread_id: input.runId, registry } });
  const feedback = act.inputs[1].at(-1);
  assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error' && feedback.tool_call_id === 'unknown');
  assert.equal(messages.length, 2);
  assert.ok(HumanMessage.isInstance(messages[0]) && AIMessage.isInstance(messages[1]) && !messages[1].tool_calls?.length);
});

test('isolation leaves incomplete, unrelated and mismatched records untouched', async () => {
  const { messages } = await buildFailedRouteHistory('continue');
  const [human, attempt, receipt] = messages;
  assert.ok(AIMessage.isInstance(attempt) && ToolMessage.isInstance(receipt));
  const other = 'delegate_capability';
  const variants = [
    [attempt, receipt], [human, attempt], [human, receipt], [human, attempt, new HumanMessage('新请求'), receipt],
    [human, attempt, new ToolMessage({ ...receipt, status: 'success' })],
    [human, attempt, new ToolMessage({ ...receipt, name: 'delegate_once' })],
    [human, attempt, new ToolMessage({ ...receipt, tool_call_id: 'other' })],
    [human, attempt, setAgentMessageMetadata(new ToolMessage({ ...receipt }), { runId: 'other' })],
    [human, attempt, setAgentMessageMetadata(new ToolMessage({ ...receipt }), { lane: 'supervisor' })],
    [human, setAgentMessageMetadata(new AIMessage({ ...attempt }), { source: 'supervisor' }), receipt],
    [human, setAgentMessageMetadata(new AIMessage({ ...attempt }), { runId: 'other' }), receipt],
    [human, setAgentMessageMetadata(new AIMessage({ ...attempt }), { lane: 'capability:general' }), receipt],
    [human, new AIMessage({ ...attempt, name: 'runSupervisor' }), receipt],
    [human, new AIMessage({ ...attempt, tool_calls: [...attempt.tool_calls!, ...attempt.tool_calls!] }), receipt],
    [human, new AIMessage({ ...attempt, tool_calls: [{ ...attempt.tool_calls![0], name: other }] }),
      new ToolMessage({ ...receipt, name: other })],
    isolateFailedRoutes(messages),
  ];
  for (const variant of variants) {
    const result = isolateFailedRoutes(variant);
    assert.equal(result.length, variant.length);
    result.forEach((message, index) => assert.equal(message, variant[index]));
  }
});
