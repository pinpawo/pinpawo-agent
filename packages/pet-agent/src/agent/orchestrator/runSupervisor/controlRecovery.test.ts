import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph } from '../runtime/graph';
import { createAgentTestSession } from '../../../testing/agentTestSession';
import { buildOrchestratorRunInput } from '../state';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';
import { planWorkForFixture, visibleItems } from './testing';
import { readCapabilityExecutions } from '../executionMessages';

class RecoveryModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: (AIMessage | ((messages: BaseMessage[]) => AIMessage))[]) { super({}); }
  _llmType() { return 'control-recovery'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    const response = this.responses.shift();
    const message = typeof response === 'function' ? response(messages) : response;
    if (!message) throw new Error('Unexpected model invocation');
    return { generations: [{ message, text: message.text }] };
  }
}
function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
const task = { capability: 'general', objective: 'Inspect the repository.' };
function delegate(id: string, item = task, briefing = 'Execute the current objective.') {
  return (messages: BaseMessage[]) => call('delegate_capability', planWorkForFixture(messages, item, briefing), id);
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
}] });

test('malformed JSON is not recast as an executable tool call', async () => {
  const invalid = new AIMessage({ content: '',
    invalid_tool_calls: [{ name: 'update_plan', id: 'bad-plan', args: '{"unfinished":', error: 'Invalid JSON', type: 'invalid_tool_call' }] });
  const supervisor = new RecoveryModel([invalid]);
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const { checkpoint, threadId } = createAgentTestSession('malformed-json');
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: threadId, registry },
  }), /must reply or explicitly request execution/);
  assert.equal(executor.inputs.length, 0);
  assert.equal(supervisor.inputs.length, 1);
  assert.equal(invalid.tool_calls?.length, 0);
  assert.equal(invalid.invalid_tool_calls?.[0]?.args, '{"unfinished":');
});

async function run(responses: ConstructorParameters<typeof RecoveryModel>[0], executor = new RecoveryModel([])) {
  const supervisor = new RecoveryModel(responses);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver(),
  });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]),
    { configurable: { thread_id: 'recovery', registry } });
  return { supervisor, executor, output };
}

for (const [name, args] of [
  ['delegate_capability', {}],
  ['delegate_capability', { item: 'unknown' }],
  ['delegate_capability', { item: 'unknown', capability: 'general', objective: 'Spoofed' }],
  ['update_plan', { complete: ['unknown'], add: [task] }],
  ['update_plan', { add: [{ ...task, capability: 'missing' }] }],
  ['update_plan', { add: [{ ...task, briefing: 'Injected' }] }],
] as const) test(`${name} rejects ${JSON.stringify(args)} without side effects and allows correction`, async () => {
  const { output, supervisor, executor } = await run([
    call('update_plan', { add: [task] }, 'create'),
    call(name, args, 'invalid'),
    delegate('corrected', task, '  Check only the relevant lines.\n'),
    new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('Verified.')]));
  const feedback = supervisor.inputs[2].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'invalid');
  assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error');
  const [item] = visibleItems(supervisor.inputs[1]);
  assert.deepEqual(visibleItems(supervisor.inputs[2]), [item]);
  assert.deepEqual(output.runSupervisorState.plan, [item]);
  assert.equal(executor.inputs.length, 1);
  const [record] = readCapabilityExecutions(output.messages);
  assert.equal(record.execution.workItemId, item.id);
  assert.equal(record.execution.briefing, '  Check only the relevant lines.\n');
});

test('a batch with an edit and a dispatch has no partial effects and can be retried', async () => {
  const { output, executor } = await run([
    call('update_plan', { add: [task] }, 'create'),
    messages => {
      const item = visibleItems(messages)[0].id;
      return new AIMessage({ content: '', tool_calls: [
        { name: 'update_plan', args: { remove: [item] }, id: 'remove' },
        { name: 'delegate_capability', args: { item }, id: 'dispatch' },
      ] });
    },
    delegate('corrected'), new AIMessage('Done.'),
  ], new RecoveryModel([new AIMessage('Delivered.')]));
  assert.deepEqual(output.messages.filter(ToolMessage.isInstance).filter(m => m.status === 'error')
    .map(m => m.tool_call_id).sort(), ['dispatch', 'remove']);
  assert.equal(executor.inputs.length, 1);
  assert.equal(output.runSupervisorState.plan[0].status, 'pending');
});

test('completion is a checklist edit, including work confirmed outside a delegation', async () => {
  const { output, executor } = await run([
    call('update_plan', { add: [task, { ...task, objective: 'Check the result.' }] }, 'create'),
    messages => call('update_plan', { complete: visibleItems(messages).map(item => item.id) }, 'complete'),
    new AIMessage('Both confirmed by the user.'),
  ]);
  assert.deepEqual(output.runSupervisorState.plan.map(i => i.status), ['completed', 'completed']);
  assert.deepEqual(readCapabilityExecutions(output.messages), []);
  assert.equal(executor.inputs.length, 0);
});
