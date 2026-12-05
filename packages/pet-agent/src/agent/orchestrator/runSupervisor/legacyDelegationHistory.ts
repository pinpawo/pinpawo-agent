import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { isToolCallContentBlock } from '../../../utils/messages';
import { readCapabilityExecutionCall } from '../executionMessages';
import { legacyDelegationArgsSchema, readLegacySelectedWork } from './protocol';

/** Only older accepted calls need a model-view copy. Preserve their native receipt pairing. */
export function projectLegacyDelegation(message: BaseMessage): BaseMessage {
  if (!AIMessage.isInstance(message)) return message;
  const native = readCapabilityExecutionCall(message);
  if (native?.metadata.source !== 'supervisor') return message;
  const { call } = native;
  const work = legacyDelegationArgsSchema.safeParse(call.args).data ?? readLegacySelectedWork(call.args);
  if (!work) return message;

  let content = message.content;
  if (Array.isArray(content)) {
    const blocks = content;
    const isCall = (block: (typeof blocks)[number]) =>
      'id' in block && block.id === call.id && (isToolCallContentBlock(block) || block.type === 'tool_call_chunk');
    const indexed = blocks.find(block => 'index' in block && isCall(block));
    const streamIndex = indexed && 'index' in indexed ? indexed.index : undefined;
    content = blocks.filter(block => !isCall(block)
      && !(streamIndex !== undefined && 'index' in block && block.index === streamIndex
        && (block.type === 'input_json_delta' || block.type === 'tool_call_chunk')));
  }
  const { tool_calls: _rawCalls, function_call: _legacyFunction, ...additional_kwargs } = message.additional_kwargs;
  return new AIMessage({
    id: message.id, name: message.name, content, additional_kwargs,
    response_metadata: message.response_metadata, usage_metadata: message.usage_metadata,
    invalid_tool_calls: message.invalid_tool_calls,
    tool_calls: [{ ...call, args: { briefing: work.briefing } }],
  });
}
