import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId, setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';

class HistoryModel extends BaseChatModel {
  constructor(private readonly turns: AIMessage[]) { super({}); }
  _llmType() { return 'synthetic-inventory-history'; }
  bindTools() { return this; }
  async _generate() {
    const message = this.turns.shift();
    if (!message) throw new Error('Unexpected model call while preparing inventory history.');
    return { generations: [{ message, text: message.text }] };
  }
}

function assistant(content: string, tool_calls: AIMessage['tool_calls'] = []) {
  return new AIMessage({ content, tool_calls, additional_kwargs: { reasoning_content: '' } });
}

/** Build once per comparison. All roles are scripted and no filesystem tools are registered. */
export async function buildDelegateOnceHistory(stopAfter?: 'plan') {
  let sequence = 0;
  const call = (name: string, args: Record<string, unknown> = {}) =>
    assistant('', [{ id: `inventory-call-${++sequence}`, name, args }]);
  const goal = '核对上周北仓入库单的商品和数量。先报商品名，等我确认后再查数量。';
  const resume = '确认是折叠伞，继续核对入库数量，按件数报。';
  const once = '单独查一下南仓上周的入库单，告诉我商品名。';
  const product = { capability: 'general', objective: '读取北仓入库单的商品名' };
  const count = { capability: 'general', objective: '核对北仓入库数量' };
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: 'general', description: '核对库存文件。', uses: [],
    instructions: defineInstructionDocument({ content: '按要求核查入库单并返回结果。' }),
  }] });
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(),
    models: {
      answer: new HistoryModel([
        call('plan_request', { goal }), call('continue'), call('delegate_once', { objective: once }),
      ]),
      act: new HistoryModel([
        call('submit_work', { source: 'plan', tasks: [product, count] }),
        call('delegate_capability', { briefing: product.objective }),
        call('review_current', { completed: true, reason: '已查到商品名称。' }),
        assistant('北仓入库的是折叠伞，请确认是否继续核对数量。'),
        call('adjust_plan', { currentTask: 'keep', reason: '用户已确认按件统计。',
          tasks: [{ ...count, objective: '将北仓折叠伞入库数量换算为件数' }] }),
        call('delegate_capability', { briefing: '核对入库箱数和每箱件数。' }),
        call('review_current', { completed: true, reason: '已换算为件数。' }),
        assistant('北仓入库折叠伞共 36 件。'),
        call('submit_work', { source: 'independent', capability: 'general', objective: once }),
        call('delegate_capability', { briefing: once }),
        assistant('南仓入库的是水杯。'),
      ]),
      subagent: new HistoryModel([assistant('折叠伞'), assistant('3 箱，每箱 12 件，共 36 件。'), assistant('水杯')]),
    },
  });
  const config = { configurable: { thread_id: 'synthetic-inventory', registry } };
  const messages: BaseMessage[] = [];
  async function turn(runId: string, text: string) {
    const human = setAgentMessageMetadata(new HumanMessage(text), { runId });
    const output = await graph.invoke({ ...buildOrchestratorRunInput([]), runId, messages: [human] }, config);
    // Each snapshot also contains earlier runs. Append only this turn, including its controls.
    messages.push(...output.messages.filter(message => getAgentMessageRunId(message) === runId));
    return output.runSupervisorState;
  }
  let runSupervisorState = await turn('inventory-plan', goal);
  if (!stopAfter) {
    await turn('inventory-continue', resume);
    runSupervisorState = await turn('inventory-once', once);
  }
  messages.forEach((message, index) => { message.id = `inventory-message-${index}`; });
  return { messages, runSupervisorState };
}
