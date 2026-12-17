import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml';
import { createInspectionRegistry, projectWorkerHistory } from './message-isolation-worker';

function pair(runId: string, status: 'success' | 'error', name = 'delegate_capability') {
  const id = 'reused-provider-id';
  const request = new AIMessage({
    id: `call-${runId}`, content: '', additional_kwargs: { reasoning_content: 'private thinking' },
    tool_calls: [{ name, id, args: { briefing: 'private briefing' } }],
  });
  const receipt = new ToolMessage({
    id: `result-${runId}`, name, tool_call_id: id, status, content: `result for ${runId}`,
  });
  return [setAgentMessageMetadata(request, { runId }), setAgentMessageMetadata(receipt, { runId })] as const;
}

test('only historical dispatches become status-bearing data, preserving other tools and current retries', () => {
  const success = pair('good', 'success');
  const failure = pair('bad', 'error');
  const lookup = pair('old-lookup', 'success', 'lookup_sample');
  const current = [...pair('now', 'error'), ...pair('retry', 'success'), ...pair('lookup', 'success', 'lookup_sample')];
  const history = [...success, ...lookup, ...failure];
  const input = [...history, new HumanMessage('Next request'), ...current];
  const before = JSON.stringify(input);
  const visible = projectWorkerHistory(input, new Set(history.map(m => m.id!)));
  for (const [index, receipt] of [[0, success[1]], [3, failure[1]]] as const) {
    const message = visible[index];
    assert.ok(AIMessage.isInstance(message) && ToolMessage.isInstance(receipt));
    assert.equal(message.id, receipt.id);
    assert.deepEqual(message.tool_calls, []);
    assert.deepEqual(message.additional_kwargs, { reasoning_content: '' });
    assert.equal(message.text, xmlTextBlock('previous_execution', receipt.text, ` role="data" status="${receipt.status}"`));
  }
  assert.deepEqual(visible.slice(1, 3), lookup);
  assert.deepEqual(visible.slice(4), input.slice(history.length));
  assert.equal(JSON.stringify(input), before);
});

test('matching provider IDs cannot create evidence across a boundary, gap or different run', () => {
  const [call, result] = pair('prior', 'success');
  const [, other] = pair('other', 'success');
  for (const id of [call.id!, result.id!]) {
    assert.deepEqual(projectWorkerHistory([call, result], new Set([id])), [call, result]);
  }
  const ids = new Set([call.id!, result.id!, other.id!]);
  for (const input of [[call, new HumanMessage('Another request'), result], [call, other], [call]]) {
    assert.deepEqual(projectWorkerHistory(input, ids), input);
  }
});

test('a raw provider call and untagged error retain only the failed receipt as data', () => {
  const name = 'delegate_capability';
  const call = new AIMessage({ id: 'raw', content: '' });
  call.additional_kwargs.tool_calls = [{ id: 'lookup', type: 'function', function: { name, arguments: '{' } }];
  const error = new ToolMessage({ id: 'failed', tool_call_id: 'lookup', name, content: 'Unavailable', status: 'error' });
  const projected = projectWorkerHistory([call, error], new Set(['raw', 'failed']));
  assert.equal(projected.length, 1);
  assert.equal(projected[0].text, xmlTextBlock('previous_execution', error.text, ' role="data" status="error"'));
});

class Script extends BaseChatModel {
  inputs: BaseMessage[][] = [];
  constructor(private readonly turns: AIMessage[]) { super({}); }
  _llmType() { return 'sample-inspection'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.turns.shift();
    assert.ok(message, 'Unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

test('the real graph records each Worker lookup and exposes the current code only after an exact match', async () => {
  const code = 'LOT-26458';
  const { registry, reads } = createInspectionRegistry(code);
  assert.deepEqual(registry.capabilities.map(c => [c.capability.name, c.toolNames]), [['general', ['lookup_sample']]]);
  const objective = 'Check the sample codes for mercury and MERCURY.';
  const call = (name: string, args: Record<string, unknown>) => new AIMessage({
    content: '', tool_calls: [{ id: name, name, args }],
  });
  const worker = new Script([
    call('lookup_sample', { sample: 'mercury' }), call('lookup_sample', { sample: 'MERCURY' }), new AIMessage(code),
  ]);
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(),
    models: {
      answer: new Script([call('delegate_once', { objective })]),
      act: new Script([call('submit_work', { source: 'independent', capability: 'general', objective }),
        call('delegate_capability', { briefing: objective }), new AIMessage(code)]),
      subagent: worker,
    },
  });
  const input = buildOrchestratorRunInput([new HumanMessage(objective)]);
  const output = await graph.invoke(input, { configurable: { thread_id: input.runId, registry } });
  assert.deepEqual(reads, ['mercury', 'MERCURY']);
  assert.ok(!JSON.stringify(worker.inputs.slice(0, 2)).includes(code));
  assert.deepEqual(worker.inputs[2].filter(ToolMessage.isInstance).map(m => m.text), ['Sample not found.', code]);
  assert.equal(readCapabilityExecutions(output.messages)[0].result.delivery?.text, code);
});
