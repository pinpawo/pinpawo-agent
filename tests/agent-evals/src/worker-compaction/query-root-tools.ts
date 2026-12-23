import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { getConfig } from '@langchain/langgraph';
import { createSupervisorWorkTools as createTools } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool';

export type Trial = { arm: 'A' | 'B'; bindings: { schema: string; history: boolean }[] };
export const trial = new AsyncLocalStorage<Trial>();

// Remove exactly one tool from the actual agent in A. B receives the original
// object. The scripted preparation is identical and never has the new tool.
export function createSupervisorWorkTools(...args: Parameters<typeof createTools>) {
  const tools = createTools(...args);
  const { queryAgentMessages, ...base } = tools;
  const current = trial.getStore();
  if (!current || getConfig()?.metadata?.evalTurn !== 2) return base;
  const definitions = Object.values(base).map(t => convertToOpenAITool(t));
  const schema = createHash('sha256').update(JSON.stringify(definitions)).digest('hex');
  current.bindings.push({ schema, history: current.arm === 'B' && !!queryAgentMessages });
  return current.arm === 'B' ? tools : base;
}
