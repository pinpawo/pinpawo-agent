import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit';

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
