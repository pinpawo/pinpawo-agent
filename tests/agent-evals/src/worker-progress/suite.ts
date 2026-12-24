import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { codeCases } from './code';
import { development } from './development';
import { investigation } from './investigation';
import { researchCases } from './research';
import type { Scenario } from './types';

const basic = [...codeCases, ...researchCases];
const extended = [development, investigation];
export const suites = { basic, extended, all: [...basic, ...extended] };

export function workspace({ capability, description, setup }: Scenario) {
  const { tools, outcome } = setup();
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'workspace', description, tools: tools.map(tool => ({ tool })) }],
    capabilities: [{ name: capability, description, uses: ['workspace'],
      instructions: defineInstructionDocument({ content: description }) }],
  });
  return { registry, outcome };
}
