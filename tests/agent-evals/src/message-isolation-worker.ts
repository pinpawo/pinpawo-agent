import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { renderExecutionHistory } from '../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit';

/** Project adjacent historical dispatch pairs only, preserving the Worker's own tool loop. */
export function projectWorkerHistory(messages: BaseMessage[], priorIds: ReadonlySet<string>): BaseMessage[] {
  const result: BaseMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const call = messages[i];
    const receipt = messages[i + 1];
    if (call.id && priorIds.has(call.id) && ToolMessage.isInstance(receipt)
      && receipt.id && priorIds.has(receipt.id)) {
      const [pair] = renderExecutionHistory([call, receipt]).projected;
      if (pair) {
        result.push(pair.data);
        i++;
        continue;
      }
    }
    result.push(call);
  }
  return result;
}

export function createInspectionRegistry(code: string) {
  const reads: string[] = [];
  const toolkit = defineToolkit({
    name: 'inspection',
    description: 'Read sample records from the inspection register.',
    tools: [{ tool: tool(({ sample }) => {
      reads.push(sample);
      return sample === 'MERCURY' ? code : 'Sample not found.';
    }, {
      name: 'lookup_sample',
      description: 'Look up the current code for a sample by its exact name.',
      schema: z.object({ sample: z.string() }).strict(),
    }) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'general',
    description: 'Inspect sample records and compare findings.',
    uses: [toolkit.name],
    instructions: defineInstructionDocument({ content: 'Verify the requested sample information and report your findings.' }),
  }] });
  return { registry, reads };
}
