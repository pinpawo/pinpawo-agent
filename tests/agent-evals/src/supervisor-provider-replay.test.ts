import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { buildModel } from '../../../services/host/src/agent/agentModels';
import { currentSupervisorTask, runSupervisorStateSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { DelegateCapabilityArgs } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { materializeDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';

type ProviderCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type ProviderMessage = {
  role: string; content: unknown; tool_calls?: ProviderCall[]; tool_call_id?: string; reasoning_content?: string;
};
type ProviderRequest = { stream: boolean; messages: ProviderMessage[]; tools?: Array<{ function: {
  name: string; parameters: { properties: Record<string, unknown>; required: string[] };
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
  const briefA = 'Inspect the input and report its receipt.';
  const briefB = `Publish the receipt confirmed by the inspection. ${receiptA}`;
  const emitted = new Map<string, DelegateCapabilityArgs>();
  const delegateAfter = (receiptId: string, callId: string, briefing: string) => (request: ProviderRequest) => {
    const receipt = request.messages.find(message => message.role === 'tool' && message.tool_call_id === receiptId);
    assert.ok(receipt, `missing confirmation: ${receiptId}`);
    const plan = runSupervisorStateSchema.parse(JSON.parse(String(receipt.content)).plan);
    const current = currentSupervisorTask(plan);
    assert.ok(current);
    const { id, capability, objective } = current;
    const work: DelegateCapabilityArgs = { item: { id, capability, objective }, briefing };
    emitted.set(callId, work);
    return toolTurn(callId, 'delegate_capability', work);
  };
  const turns = [
    toolTurn('entry', 'plan_request', { goal }),
    toolTurn('submit', 'submit_work', { source: 'plan', tasks: [a, b] }),
    delegateAfter('submit', 'delegate-a', briefA),
    reply(receiptA),
    toolTurn('review-a', 'review_current', { completed: true, reason: receiptA }),
    (request: ProviderRequest) => {
      const prior = request.messages.find(message => message.role === 'tool' && message.tool_call_id === 'delegate-a');
      assert.ok(prior);
      const delivery = JSON.parse(String(prior.content)).delivery.text;
      return delegateAfter('review-a', 'delegate-b', `Publish the receipt confirmed by the inspection. ${delivery}`)(request);
    },
    reply(receiptB),
    toolTurn('review-b', 'review_current', { completed: true, reason: receiptB }),
    reply(receiptB),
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
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Find the receipt and publish it.')]), {
    configurable: { thread_id: 'supervisor-provider-replay', registry }, signal: AbortSignal.timeout(15_000),
  });
  const supervisorRequests = requests.filter(request => request.tools?.some(tool => tool.function.name === 'delegate_capability'));
  for (const request of supervisorRequests) {
    const submit = request.tools!.find(tool => tool.function.name === 'submit_work')!.function.parameters;
    assert.deepEqual(Object.keys(submit.properties).sort(), ['briefing', 'capability', 'objective', 'source', 'tasks']);
    const adjustment = request.tools!.find(tool => tool.function.name === 'adjust_plan')!.function.parameters;
    assert.deepEqual(Object.keys(adjustment.properties).sort(), ['adjustedGoal', 'currentTask', 'reason', 'tasks']);
    assert.deepEqual([...adjustment.required].sort(), ['currentTask', 'reason', 'tasks']);
    const schema = request.tools!.find(tool => tool.function.name === 'delegate_capability')!.function.parameters;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['briefing', 'item']);
    assert.deepEqual([...schema.required].sort(), ['briefing', 'item']);
    const item = schema.properties.item as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(Object.keys(item.properties).sort(), ['capability', 'id', 'objective']);
    assert.deepEqual([...item.required].sort(), ['capability', 'id', 'objective']);
    for (const message of request.messages) {
      for (const call of message.tool_calls ?? []) {
        if (call.function.name !== 'delegate_capability') continue;
        assert.ok(call.id === 'delegate-a' || call.id === 'delegate-b');
        assert.deepEqual(JSON.parse(call.function.arguments), emitted.get(call.id));
        assert.equal(message.reasoning_content, `fixture reasoning for ${call.id}`);
      }
    }
  }
  assert.equal(requests.length, turns.length);
  assert.equal(supervisorRequests.length, 6);
  const replayedDelegations = (messages: ProviderMessage[]) => messages.flatMap(message => message.tool_calls ?? [])
    .filter(call => call.function.name === 'delegate_capability').map(call => call.id);
  const beforeB = supervisorRequests[3].messages;
  assert.deepEqual(replayedDelegations(beforeB), ['delegate-a']);
  const indexOf = (id: string) => beforeB.findIndex(message => message.tool_calls?.some(call => call.id === id));
  const submitIndex = indexOf('submit');
  assert.ok(submitIndex >= 0);
  const initialPlan = runSupervisorStateSchema.parse(JSON.parse(String(beforeB[submitIndex + 1].content)).plan);
  const aIndex = indexOf('delegate-a');
  const reviewIndex = indexOf('review-a');
  assert.ok(aIndex >= 0 && reviewIndex > aIndex);
  assert.equal(beforeB[aIndex + 1].tool_call_id, 'delegate-a');
  assert.ok(JSON.stringify(beforeB[aIndex + 1].content).includes(receiptA));
  assert.equal(beforeB[reviewIndex + 1].tool_call_id, 'review-a');
  const afterReviewA = runSupervisorStateSchema.parse(JSON.parse(String(beforeB[reviewIndex + 1].content)).plan);
  assert.deepEqual(afterReviewA.plan, [{ ...initialPlan.plan[0], status: 'completed' }, initialPlan.plan[1]]);

  const afterB = supervisorRequests[4].messages;
  assert.deepEqual(replayedDelegations(afterB), ['delegate-a', 'delegate-b']);
  assert.equal(afterB.some(message => message.tool_calls?.some(call => call.function.name === 'adjust_plan')), false);
  const bIndex = afterB.findIndex(message => message.tool_calls?.some(call => call.id === 'delegate-b'));
  assert.ok(bIndex >= 0);
  assert.equal(afterB[bIndex + 1].tool_call_id, 'delegate-b');
  assert.ok(JSON.stringify(afterB[bIndex + 1].content).includes(receiptB));

  for (const [request, task, briefing] of [[requests[3], a.objective, briefA], [requests[6], b.objective, briefB]] as const) {
    const handoff = materializeDelegation({ userRequest: goal, task, briefing });
    assert.ok(request.messages.some(message => message.role === 'user' && message.content === handoff.text),
      'Worker receives the confirmed task, briefing and trusted goal in its model input.');
  }
  const executions = readCapabilityExecutions(result.messages);
  assert.deepEqual(executions.map(execution => [execution.call.id, execution.result.delivery?.text]), [
    ['delegate-a', receiptA], ['delegate-b', receiptB],
  ]);
  assert.equal(executions[1].execution.workItemId, initialPlan.plan[1].id);
  for (const [index, record] of executions.entries()) {
    const item = [a, b][index];
    const id = result.runSupervisorState.plan[index].id;
    const briefing = index === 0 ? briefA : briefB;
    assert.deepEqual(record.call.args, emitted.get(record.call.id!));
    assert.deepEqual(record.call.args, { item: { ...item, id }, briefing });
    assert.equal(record.source, 'plan');
    assert.equal(record.goal, goal);
    assert.equal(record.execution.workItemId, id);
  }
  assert.deepEqual(result.runSupervisorState.plan.map(item => item.status), ['completed', 'completed']);
  assert.equal(result.messages.at(-1)?.text, receiptB);
});
