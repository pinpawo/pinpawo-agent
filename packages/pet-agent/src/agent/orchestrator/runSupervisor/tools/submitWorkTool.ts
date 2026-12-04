import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { submitWorkSchema } from '../protocol';
import type { SupervisorAgentState } from '../state';

export function createSubmitWorkTool(context: Pick<SupervisorControlContext, 'allowedCapabilityNames' | 'runId'>) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    if (!context.allowedCapabilityNames.includes(args.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    const work = { ...args, id: workItemId(context.runId, runtime.toolCallId) };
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
    description: 'Prepare a single independent task outside a plan. Returns the accepted item and its full briefing for delegate_capability.',
  });
}
