import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { SupervisorDecisionError } from '../controlContext';
import { submitWorkSchema } from '../protocol';
import type { SupervisorAgentState } from '../state';

export function createSubmitWorkTool(allowedCapabilityNames: readonly string[]) {
  return tool((work, runtime: ToolRuntime<SupervisorAgentState>) => {
    if (!allowedCapabilityNames.includes(work.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    return new Command({ update: {
      independentWork: work,
      messages: [new ToolMessage({
        name: 'submit_work', tool_call_id: runtime.toolCallId,
        content: JSON.stringify(work),
      })],
    } });
  }, {
    name: 'submit_work',
    schema: submitWorkSchema,
    verboseParsingErrors: true,
    description: 'Prepare one independent work item and its full briefing for this invocation. Then call delegate_capability to execute it.',
  });
}
