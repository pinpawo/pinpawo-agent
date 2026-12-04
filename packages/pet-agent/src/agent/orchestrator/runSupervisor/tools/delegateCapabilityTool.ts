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
import { acceptanceGoal, currentSupervisorTask, type RunSupervisorState, type SupervisorAgentState } from '../state';
import { supervisorWorkMessages } from '../workMessages';

export function planDelegationContext(
  plan: RunSupervisorState, allowedCapabilityNames: readonly string[], work: DelegateCapabilityArgs,
): Pick<SelectedWork, 'goal' | 'origin'> & { workItemId: string } {
  const current = currentSupervisorTask(plan);
  if (!current) throw new SupervisorDecisionError('There is no planned task to execute.');
  if (work.capability !== current.capability || work.objective !== current.objective) {
    throw new SupervisorDecisionError('Use the exact capability and objective of the current pending plan item.');
  }
  if (!allowedCapabilityNames.includes(work.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { workItemId: current.id, goal: acceptanceGoal(plan), origin: { source: 'plan' } };
}

function independentDelegationContext(
  submitted: SupervisorAgentState['independentWork'], work: DelegateCapabilityArgs, goal: string,
): Pick<SelectedWork, 'goal' | 'origin'> & { workItemId: string } {
  if (!submitted) throw new SupervisorDecisionError('Call submit_work before delegating independent work.');
  const { id, ...accepted } = submitted;
  if (!isDeepStrictEqual(accepted, work)) {
    throw new SupervisorDecisionError('Use the exact capability, objective and briefing returned by submit_work.');
  }
  return { workItemId: id, goal, origin: { source: 'independent' } };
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
  // Copy message fields so serialized constructor arguments contain only the
  // resolved work and preserved message metadata.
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

type DelegationRuntime = ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>;

/** Validate the explicit work and attach its trusted goal and origin to the native call. */
export function createDelegateCapabilityTool(input: RunSupervisorInput, messageCount: number) {
  return tool((args, runtime: DelegationRuntime) => {
    const state = runtime.state;
    if (input.delegationBudgetReached) {
      throw new SupervisorDecisionError('The run has reached its execution limit. Answer using the available results.');
    }
    const fromPlan = input.work === 'plan' && !state.independentWork;
    const { workItemId, goal, origin } = fromPlan
      ? planDelegationContext(state.runSupervisorState, input.catalog.capabilityNames, args)
      : independentDelegationContext(state.independentWork, args, input.userRequest);
    const { capability, objective, briefing } = args;
    const work: SelectedWork = { item: { id: workItemId, capability, objective }, briefing, goal, origin };
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      ...(input.work === 'plan' && !isDeepStrictEqual(state.runSupervisorState, input.state)
        ? { runSupervisorState: state.runSupervisorState } : {}),
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      // The independent submission and its confirmation stay local.
      messages: delegationMessages(supervisorControlContext(input),
        state.messages.slice(input.work === 'plan' ? messageCount : -1), work, runtime.toolCallId),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, verboseParsingErrors: true,
    schema: delegateCapabilitySchema,
    description: 'Execute the current plan item or the independent item prepared with submit_work. Pass its exact capability, objective and full briefing.',
  });
}
