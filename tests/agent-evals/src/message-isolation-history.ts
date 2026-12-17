import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  ENTRY_ROUTING_LANE, getAgentMessageMetadata, getAgentMessageRunId, isPublicConversationMessage, setAgentMessageMetadata,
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
  const { messages, runSupervisorState } = await graph.invoke(input, {
    configurable: { thread_id: input.runId, registry },
  });
  return { messages, runSupervisorState };
}

/** Change only the ownership of a complete failed Entry pair in the comparison arm. */
export function isolateFailedRoutes(messages: readonly BaseMessage[]): BaseMessage[] {
  const isolated = [...messages];
  let requestRunId: string | null = null;
  for (const [index, message] of messages.entries()) {
    if (!isPublicConversationMessage(message)) continue;
    if (HumanMessage.isInstance(message)) requestRunId = getAgentMessageRunId(message);
    if (!requestRunId || !AIMessage.isInstance(message) || message.name || message.tool_calls?.length !== 1
      || getAgentMessageRunId(message) !== requestRunId || getAgentMessageMetadata(message).source) continue;
    const [call] = message.tool_calls;
    const receipt = messages[index + 1];
    if (!call.id?.trim() || !Object.hasOwn(requests, call.name) || !ToolMessage.isInstance(receipt)
      || !isPublicConversationMessage(receipt) || receipt.status !== 'error'
      || receipt.name !== call.name || receipt.tool_call_id !== call.id) continue;
    // ToolNode errors normally have no runId. Never override a conflicting identity.
    const receiptRunId = getAgentMessageRunId(receipt);
    if (receiptRunId && receiptRunId !== requestRunId) continue;
    const routing = { lane: ENTRY_ROUTING_LANE, runId: requestRunId };
    isolated[index] = setAgentMessageMetadata(new AIMessage({ ...message }), routing);
    isolated[index + 1] = setAgentMessageMetadata(new ToolMessage({ ...receipt }), routing);
  }
  return isolated;
}
