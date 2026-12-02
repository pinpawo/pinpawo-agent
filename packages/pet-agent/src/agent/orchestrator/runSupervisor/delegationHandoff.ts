import type { BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { mergeCapabilityDisclosure } from './capabilityDisclosure';
import { supervisorControlContext } from './input';
import { delegateCapabilityDefinition } from './protocol';
import type { RunSupervisorInput } from './runner';
import type { SupervisorAgentState } from './state';
import { supervisorWorkMessages } from './workMessages';
import { selectPlannedDelegation } from './workQueue';

/** Supervisor tool: select the item and hand off. Only Root runs the Capability. */
export function createSupervisorDelegationHandoff(input: RunSupervisorInput, messageCount: number) {
  const context = supervisorControlContext(input);
  return tool((_args, runtime: ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>) => {
    const { state, toolCallId } = runtime;
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      runDelegationTarget: selectPlannedDelegation(state.runSupervisorState, toolCallId),
      runSupervisorState: state.runSupervisorState,
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages: supervisorWorkMessages(context, state.messages.slice(messageCount), true),
    } });
  }, delegateCapabilityDefinition);
}
