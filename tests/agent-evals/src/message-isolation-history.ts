import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  getAgentMessageMetadata, getAgentMessageRunId, isEntryRoutingMessage,
} from '../../../packages/pet-agent/src/agent/messages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';

const requests = {
  continue: '继续上次没有核对完的北仓入库单。',
  delegate_once: '只查一下北仓上周的入库单，告诉我商品名。',
  plan_request: '先核对北仓入库单的商品，再核对数量，最后汇总。',
};
type Route = keyof typeof requests;

class FailedRouteModel extends BaseChatModel {
  private turn = 0;
  constructor(private readonly route: Route) { super({}); }
  _llmType() { return 'synthetic-failed-entry-route'; }
  bindTools(tools: { name?: string }[]) {
    if (!tools.some(tool => tool.name === this.route)) throw new Error(`Entry did not bind ${this.route}.`);
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    const id = `failed-${this.route}`;
    const last = messages.at(-1);
    const first = this.turn++ === 0;
    if (!first && (this.turn !== 2 || !ToolMessage.isInstance(last) || last.status !== 'error'
      || last.name !== this.route || last.tool_call_id !== id)) {
      throw new Error(`Expected Entry feedback for ${this.route}.`);
    }
    // Empty arguments are valid for continue, but the saved plan is empty.
    // The other two calls omit a required field.
    const message = new AIMessage({
      content: first ? '' : '这次没能核对北仓入库单。',
      tool_calls: first ? [{ name: this.route, id, args: {} }] : [],
      additional_kwargs: { reasoning_content: '' },
    });
    return { generations: [{ message, text: message.text }] };
  }
}

/** Use the graph's own ToolNode feedback and preserve the exact Root history. */
export async function buildFailedRouteHistory(name: Route) {
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: 'general', description: '核对库存文件。', uses: [],
    instructions: defineInstructionDocument({ content: '按要求核查入库单并返回结果。' }),
  }] });
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(), models: { act: new FailedRouteModel(name) },
  });
  const input = buildOrchestratorRunInput([new HumanMessage(requests[name])]);
  const { messages, workQueue, workQueueRunId } = await graph.invoke(input, {
    configurable: { thread_id: input.runId, registry },
  });
  return { messages, workQueue, workQueueRunId };
}

/** Restore the old main-lane pair only for the scripted failed route controls. */
export function exposeFailedRoutes(messages: BaseMessage[], failedIds: readonly string[]): BaseMessage[] {
  return messages.map(message => {
    if (!message.id || !failedIds.includes(message.id)) return message;
    if (!isEntryRoutingMessage(message) || !getAgentMessageRunId(message)) throw new Error('Missing Entry ownership');
    const { lane, runId, ...other } = getAgentMessageMetadata(message);
    if (AIMessage.isInstance(message)) {
      return new AIMessage({ ...message, additional_kwargs: { ...message.additional_kwargs, pinpawo: { ...other, runId } } });
    }
    if (!ToolMessage.isInstance(message) || message.status !== 'error') throw new Error('Expected a failed route');
    const { pinpawo, ...additional_kwargs } = message.additional_kwargs;
    return new ToolMessage({ ...message, additional_kwargs });
  });
}
