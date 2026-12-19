import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { escapeXmlAttribute, xmlTextBlock } from '../../../prompts/xml';
import { isToolCallContentBlock, readMessageToolCalls } from '../../../utils/messages';
import { getAgentMessageRunId } from '../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';

// A malformed response can retain a provider-side call even without a parsed
// tool_calls entry. Discard the whole dispatch message, including its reasoning.
function containsDispatch(message: AIMessage) {
  const name = DELEGATE_CAPABILITY_TOOL_NAME;
  const raw = message.additional_kwargs.tool_calls;
  return message.tool_calls?.some(call => call.name === name)
    || message.invalid_tool_calls?.some(call => call.name === name)
    || (Array.isArray(raw) && raw.some(call => call?.function?.name === name))
    || (Array.isArray(message.content) && message.content.some(block =>
      isToolCallContentBlock(block) && 'name' in block && block.name === name));
}

/**
 * Render selected history for a model that should see execution evidence.
 * Native runs keep their full protocol. Root and the caller's ID reservations
 * always use the original messages.
 */
export function renderExecutionHistory(
  messages: readonly BaseMessage[],
  nativeRunIds?: ReadonlySet<string>,
  projectReceipt: (receipt: ToolMessage) => BaseMessage = receipt => receipt,
) {
  const projected: { call: AIMessage; receipt: ToolMessage; data: AIMessage }[] = [];
  const unpaired: BaseMessage[] = [];
  const rendered: BaseMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const runId = getAgentMessageRunId(message);
    if (runId && nativeRunIds?.has(runId)) {
      rendered.push(message);
      continue;
    }
    if (ToolMessage.isInstance(message) && message.name === DELEGATE_CAPABILITY_TOOL_NAME) {
      unpaired.push(message);
      continue;
    }
    if (!AIMessage.isInstance(message) || !containsDispatch(message)) {
      rendered.push(message);
      continue;
    }
    // A dispatch is exclusive. Never associate a dangling call with a receipt
    // across another turn, or turn a dangling receipt into evidence.
    const calls = readMessageToolCalls(message);
    const receipt = messages[index + 1];
    if (calls.length !== 1 || calls[0].name !== DELEGATE_CAPABILITY_TOOL_NAME
      || !ToolMessage.isInstance(receipt) || receipt.name !== calls[0].name
      || receipt.tool_call_id !== calls[0].id || getAgentMessageRunId(receipt) !== runId) {
      unpaired.push(message);
      continue;
    }
    index++;
    const status = receipt.status ? ` status="${escapeXmlAttribute(receipt.status)}"` : '';
    const data = new AIMessage({
      id: receipt.id,
      content: xmlTextBlock('previous_execution', projectReceipt(receipt).text, ` role="data"${status}`),
      additional_kwargs: { reasoning_content: '' },
    });
    projected.push({ call: message, receipt, data });
    rendered.push(data);
  }
  return { messages: rendered, projected, unpaired };
}
