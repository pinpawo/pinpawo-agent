import { isDeepStrictEqual } from 'node:util';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { isToolCallContentBlock } from '../../../../utils/messages';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import { mergeCapabilityDisclosure } from '../capabilityDisclosure';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import { supervisorControlContext } from '../input';
import { delegateCapabilitySchema, type DelegateCapabilityArgs, type SelectedWork } from '../protocol';
import type { RunSupervisorInput } from '../runner';
import { acceptanceGoal, currentSupervisorTask, type SupervisorAgentState } from '../state';
import { supervisorWorkMessages } from '../workMessages';

export function selectWork(input: Pick<RunSupervisorInput, 'work' | 'userRequest' | 'catalog'>,
  state: Pick<SupervisorAgentState, 'runSupervisorState' | 'independentItems'>,
  { selection, briefing }: DelegateCapabilityArgs): SelectedWork {
  if (input.work === 'once') {
    if (selection.source !== 'independent') throw new SupervisorDecisionError('Select an independent item for this invocation.');
    const item = state.independentItems[selection.index];
    if (!item) throw new SupervisorDecisionError('Submit work and select an existing independent item index.');
    return { item, goal: input.userRequest, briefing, origin: { source: 'independent' } };
  }
  if (selection.source !== 'plan') throw new SupervisorDecisionError('Select a plan item for this invocation.');
  const plan = state.runSupervisorState;
  const current = currentSupervisorTask(plan);
  if (!current) throw new SupervisorDecisionError('There is no planned task to execute.');
  const item = plan.plan[selection.index];
  if (item !== current) {
    throw new SupervisorDecisionError('Select the index of the current pending plan item.');
  }
  const { capability, objective, id: planItemId } = item;
  if (!input.catalog.capabilityNames.includes(capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { item: { capability, objective }, goal: acceptanceGoal(plan), briefing, origin: { source: 'plan', planItemId } };
}

export function delegationMessages(context: SupervisorControlContext, messages: BaseMessage[], work: SelectedWork, callId: string) {
  const records = supervisorWorkMessages(context, messages, true);
  const request = records.at(-1);
  if (!AIMessage.isInstance(request) || request.tool_calls?.length !== 1 || request.tool_calls[0].id !== callId) {
    throw new Error('Capability handoff requires exactly its native tool call.');
  }
  const [call] = request.tool_calls;
  // The Root call carries standardized execution args, preserving this tool
  // call's identity. Providers can replay a duplicate call from content, so
  // drop those copies and let AIMessage rebuild the v1 block from tool_calls.
  let content = request.content;
  if (Array.isArray(content)) {
    const blocks = content;
    const isSelectedCall = (block: (typeof blocks)[number]) =>
      'id' in block && block.id === callId && (isToolCallContentBlock(block) || ('type' in block && block.type === 'tool_call_chunk'));
    const providerCall = blocks.find(block => 'type' in block && block.type === 'tool_use' && isSelectedCall(block));
    const streamIndex = providerCall && 'index' in providerCall ? providerCall.index : undefined;
    content = blocks.filter(block => !isSelectedCall(block)
      && !(streamIndex !== undefined && 'type' in block && block.type === 'input_json_delta'
        && 'index' in block && block.index === streamIndex));
  }
  const { tool_calls: _rawToolCalls, ...additional_kwargs } = request.additional_kwargs;
  // Copy message fields, not LangChain's internal constructor arguments,
  // which still contain the original selection when the message is serialized.
  records[records.length - 1] = new AIMessage({
    id: request.id,
    name: request.name,
    content,
    additional_kwargs,
    response_metadata: request.response_metadata,
    usage_metadata: request.usage_metadata,
    invalid_tool_calls: request.invalid_tool_calls,
    tool_calls: [{ ...call, args: work }],
  });
  return records;
}

/** Select one entry. Root sees the resolved execution arguments, not an index. */
export function createDelegateCapabilityTool(input: RunSupervisorInput, messageCount: number) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>) => {
    const state = runtime.state;
    const work = selectWork(input, state, args);
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      ...(input.work === 'plan' && !isDeepStrictEqual(state.runSupervisorState, input.state)
        ? { runSupervisorState: state.runSupervisorState } : {}),
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      // Independent candidates and their submit_work ToolMessages are local.
      // Only the selected native call is needed at the Root boundary.
      messages: delegationMessages(supervisorControlContext(input),
        state.messages.slice(input.work === 'once' ? -1 : messageCount), work, runtime.toolCallId),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Select one item by its source and zero-based index, write its briefing, and hand off execution.',
  });
}
