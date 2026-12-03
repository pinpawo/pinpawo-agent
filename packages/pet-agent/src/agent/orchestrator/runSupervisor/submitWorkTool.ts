import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { SupervisorDecisionError } from './controlContext';
import { supervisorTaskSchema } from './protocol';
import type { SupervisorAgentState } from './state';

export function createSubmitWorkTool(allowedCapabilityNames: readonly string[]) {
  return tool(({ items }, runtime: ToolRuntime<SupervisorAgentState>) => {
    if (items.some(({ capability }) => !allowedCapabilityNames.includes(capability))) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    return new Command({ update: {
      independentItems: items,
      messages: [new ToolMessage({
        name: 'submit_work', tool_call_id: runtime.toolCallId,
        content: JSON.stringify({ items: items.map((item, index) => ({ index, ...item })) }),
      })],
    } });
  }, {
    name: 'submit_work',
    schema: z.object({ items: z.array(supervisorTaskSchema).min(1).max(24) }).strict(),
    description: 'Define this invocation’s independent work candidates. Usually submit one item. The list replaces previous unselected candidates; it does not start execution or change a plan.',
  });
}
