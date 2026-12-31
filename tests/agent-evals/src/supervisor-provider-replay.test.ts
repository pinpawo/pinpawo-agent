import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { buildModel } from '../../../services/host/src/agent/agentModels';
import { supervisorPlanViewSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { materializeDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { projectedReceiptText } from './delegation-receipt';

type ProviderCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type ProviderMessage = {
  role: string; content: unknown; tool_calls?: ProviderCall[]; tool_call_id?: string; reasoning_content?: string;
};
type ProviderRequest = { stream: boolean; messages: ProviderMessage[]; tools?: Array<{ function: {
  name: string; parameters: { properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
} }> };

function toolTurn(id: string, name: string, args: object) {
  return { role: 'assistant', reasoning_content: `fixture reasoning for ${id}`,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
const reply = (content: string) => ({ role: 'assistant', content });

test('Host provider and Root share the confirmed delegation and its paired receipt when advancing from A to B', async (t) => {
  const goal = 'Inspect the input, then publish the confirmed receipt.';
  const a = { capability: 'inspector', objective: 'Inspect the input.' };
  const b = { capability: 'publisher', objective: 'Publish the confirmed receipt.' };
  const receiptA = 'Verified input receipt IN-7034.';
  const receiptB = 'Published output receipt OUT-8902.';
  const briefA = '';
  const briefB = `Publish the receipt confirmed by the inspection. ${receiptA}`;

  const assigned = (request: ProviderRequest, index: number) => {
    const receipt = request.messages.find(message => message.tool_call_id === 'submit');
    return supervisorPlanViewSchema.parse(JSON.parse(String(receipt?.content))).items[index].id;
  };
  const turns = [
    toolTurn('entry', 'plan_request', { goal }),
    toolTurn('submit', 'update_plan', { add: [a, b] }),
    (request: ProviderRequest) => toolTurn('delegate-a', 'delegate_capability', { item: assigned(request, 0) }),
    reply(receiptA),
    (request: ProviderRequest) => toolTurn('complete-a', 'update_plan', { complete: [assigned(request, 0)] }),
    (request: ProviderRequest) => {
      const prior = request.messages.findIndex(message => message.role === 'tool' && message.tool_call_id === 'delegate-a');
      assert.ok(prior >= 0);
      const report = request.messages[prior + 1];
      assert.equal(report.role, 'assistant');
      const delivery = report.content;
      assert.equal(delivery, receiptA);
      return toolTurn('delegate-b', 'delegate_capability', { item: assigned(request, 1), briefing: `Publish the receipt confirmed by the inspection. ${delivery}` });
    },
    reply(receiptB),
    (request: ProviderRequest) => toolTurn('complete-b', 'update_plan', { complete: [assigned(request, 1)] }),
    (request: ProviderRequest) => {
      const receipt = request.messages.find(message => message.tool_call_id === 'delegate-b');
      const { message_id } = JSON.parse(String(receipt?.content));
      assert.ok(message_id);
      return toolTurn('read-b', 'query_agent_messages', { message_id, detail: 'full' });
    },
    reply(receiptB),
    reply('Both receipts confirmed.'),
  ];
  const requests: ProviderRequest[] = [];
  const modelName = 'deepseek-v4-pro';
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request: ProviderRequest = JSON.parse(Buffer.concat(chunks).toString());
    const turn = turns[requests.length];
    requests.push(request);
    if (!turn || request.stream) { res.writeHead(400).end('Unexpected fixture request'); return; }
    let delta;
    try { delta = typeof turn === 'function' ? turn(request) : turn; }
    catch (error) { res.writeHead(422).end(String(error)); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `response-${requests.length}`, object: 'chat.completion', created: 1, model: modelName,
      choices: [{ index: 0, message: delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const model = buildModel({ model: modelName, baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', maxRetries: 0 },
    { streaming: false });

  const registry = compileAgentRegistry({ toolkits: [], capabilities: [a, b].map(({ capability, objective }) => ({
    name: capability, description: objective, uses: [], instructions: defineInstructionDocument({ content: objective }),
  })) });
  const graph = createOrchestratorGraph({ models: { act: model, answer: model, subagent: model }, checkpoint: new MemorySaver() });
  const requestText = 'Find the receipt and publish it.';
  const run = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), {
    configurable: { thread_id: 'supervisor-provider-replay', registry }, signal: AbortSignal.timeout(15_000),
  });
  const result = await run(requestText);
  await run('What was confirmed?');
  const supervisorRequests = requests.filter(request => request.tools?.some(tool => tool.function.name === 'delegate_capability'));
  for (const request of supervisorRequests) {
    assert.equal(request.messages.filter(m => m.role === 'user' && m.content === requestText).length, 1);
    assert.equal(request.messages.filter(m => m.role === 'user' && String(m.content).includes(goal)).length, 1);
    const change = request.tools!.find(tool => tool.function.name === 'update_plan')!.function.parameters;
    assert.deepEqual(Object.keys(change.properties).sort(), ['add', 'complete', 'remove', 'update']);
    assert.ok(request.tools!.some(tool => tool.function.name === 'list_work'));
    const schema = request.tools!.find(tool => tool.function.name === 'delegate_capability')!.function.parameters;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['briefing', 'item']);
    assert.deepEqual(schema.required, ['item']);
    assert.equal(schema.additionalProperties, false);
    for (const message of request.messages) {
      for (const call of message.tool_calls ?? []) {
        if (call.function.name !== 'delegate_capability') continue;
        assert.ok(call.id === 'delegate-a' || call.id === 'delegate-b');
        assert.deepEqual(JSON.parse(call.function.arguments), call.id === 'delegate-a'
          ? { item: assigned(request, 0) } : { item: assigned(request, 1), briefing: briefB });
        assert.equal(message.reasoning_content, `fixture reasoning for ${call.id}`);
      }
    }
  }
  assert.equal(requests.length, turns.length);
  assert.equal(supervisorRequests.length, 7);
  // The first native delivery enables lookup even without a Worker note.
  const lookupBindings = supervisorRequests.map(request =>
    request.tools!.some(tool => tool.function.name === 'query_agent_messages'));
  assert.deepEqual(lookupBindings, [false, false, true, true, true, true, true]);
  const replayedDelegations = (messages: ProviderMessage[]) => messages.flatMap(message => message.tool_calls ?? [])
    .filter(call => call.function.name === 'delegate_capability').map(call => call.id);
  const beforeB = supervisorRequests[3].messages;
  assert.deepEqual(replayedDelegations(beforeB), ['delegate-a']);
  const indexOf = (id: string) => beforeB.findIndex(message => message.tool_calls?.some(call => call.id === id));
  const submitIndex = indexOf('submit');
  assert.ok(submitIndex >= 0);
  const initialPlan = supervisorPlanViewSchema.parse(JSON.parse(String(beforeB[submitIndex + 1].content)));
  const aIndex = indexOf('delegate-a');
  const completeIndex = indexOf('complete-a');
  assert.ok(aIndex >= 0 && completeIndex > aIndex);
  assert.equal(beforeB[completeIndex + 1].tool_call_id, 'complete-a');
  const afterA = supervisorPlanViewSchema.parse(JSON.parse(String(beforeB[completeIndex + 1].content)));
  assert.deepEqual(afterA.items, [{ ...initialPlan.items[0], status: 'completed' }, initialPlan.items[1]]);

  const afterB = supervisorRequests[4].messages;
  assert.deepEqual(replayedDelegations(afterB), ['delegate-a', 'delegate-b']);
  assert.deepEqual(replayedDelegations(requests[6].messages), ['delegate-a']);

  for (const [request, task, briefing] of [[requests[3], a.objective, briefA], [requests[6], b.objective, briefB]] as const) {
    const handoff = materializeDelegation({ task, briefing });
    assert.equal(request.messages.filter(m => m.role === 'user' && String(m.content).includes(goal)).length, 1);
    assert.ok(request.messages.some(message => message.role === 'user' && message.content === handoff.text),
      'Worker receives the confirmed task and briefing separately from the goal.');
  }
  const goals = queryAgentMessages(result.messages).goals('all').select().messages;
  assert.deepEqual(goals.map(m => [m.id, m.text]), [['goal:' + result.runId, goal]]);
  const executions = readCapabilityExecutions(result.messages);
  assert.deepEqual(executions.map(execution => [execution.call.id, execution.result.delivery?.text]), [
    ['delegate-a', receiptA], ['delegate-b', receiptB],
  ]);
  for (const [index, record] of executions.entries()) {
    const item = [a, b][index];
    const id = initialPlan.items[index].id;
    const briefing = index === 0 ? briefA : briefB;
    assert.deepEqual(record.call.args, index === 0 ? { item: id } : { item: id, briefing });
    assert.equal(record.execution.capability, item.capability);
    assert.equal(record.execution.task, item.objective);
    assert.equal(record.execution.briefing, briefing);
    assert.equal(record.metadata.runId, result.runId);
    assert.equal(record.execution.workItemId, id);
    const receipt = result.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === record.call.id);
    assert.ok(receipt?.id);
    assert.equal(record.messageId, receipt.id);
    assert.ok(record.result.delivery && !('id' in record.result.delivery));
    for (const request of requests) {
      const { messages } = request;
      const call = messages.findIndex(m => m.tool_calls?.some(c => c.id === record.call.id));
      if (call < 0) continue;
      const paired = messages[call + 1];
      assert.equal(paired.role, 'tool');
      assert.equal(paired.tool_call_id, record.call.id);
      if (supervisorRequests.includes(request)) {
        const { delivery, ...ack } = record.result;
        assert.deepEqual(JSON.parse(String(paired.content)), { ...ack, message_id: receipt.id });
        assert.equal(messages[call + 2].role, 'assistant');
        assert.equal(messages[call + 2].content, delivery.text);
        assert.equal(messages.filter(m => m.role === 'assistant' && m.content === delivery.text).length, 1);
      } else {
        assert.deepEqual(JSON.parse(String(paired.content)), { ...record.result, message_id: receipt.id });
      }
    }
  }
  // The next Entry receives the same payloads as read-only history, without native calls.
  const nextEntry = requests.at(-1)!.messages;
  assert.deepEqual(replayedDelegations(nextEntry), []);
  const projected = nextEntry.flatMap(m => {
    const text = m.role === 'assistant' && typeof m.content === 'string' ? projectedReceiptText(m.content) : undefined;
    return text === undefined ? [] : [JSON.parse(text)];
  });
  assert.deepEqual(projected, executions.map(r => ({ ...r.result, message_id: r.messageId })));
  const lookup = supervisorRequests.at(-1)!.messages.find(message => message.tool_call_id === 'read-b');
  const { records } = JSON.parse(String(lookup?.content));
  assert.equal(records.length, 1);
  assert.equal(records[0].message_id, executions[1].messageId);
  assert.deepEqual(records[0].delivery, executions[1].result.delivery);
  assert.deepEqual(result.workQueue?.items, initialPlan.items.map(item => ({ ...item, status: 'completed' })));
  assert.equal(result.messages.at(-1)?.text, receiptB);
});
