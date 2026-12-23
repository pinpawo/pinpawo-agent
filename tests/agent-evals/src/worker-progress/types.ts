import type { StructuredTool } from '@langchain/core/tools';

// Only the request, capability description and tools enter the graph.
// The key is for blind semantic review after all calls finish.
export interface Scenario {
  id: string;
  request: string;
  capability: string;
  description: string;
  kind: 'complete' | 'conflict' | 'gap';
  key: string;
  setup(): { tools: StructuredTool[]; outcome?: () => unknown };
}
