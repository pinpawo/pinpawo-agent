import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { createInspectionRegistry } from './message-isolation-worker';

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
