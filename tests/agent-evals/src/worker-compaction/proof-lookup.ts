import { AsyncLocalStorage } from 'node:async_hooks';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createSupervisorWorkTools as nativeTools } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool';
import { searchTools } from './proof-search';
import type { arms, loadDelivery } from './proof-cases';
import { compactRecords, executionRecords } from './proof-evidence';

type Sample = ReturnType<typeof loadDelivery>;
type Arm = typeof arms[number];
export const lookup = new AsyncLocalStorage<{ sample: Sample; arm: Arm } | undefined>();

export function withSearch<T>(sample: Sample, arm: Arm, run: () => T) {
  return lookup.run({ sample, arm }, run);
}

export function historyTool(sample: Sample) {
  return tool(({ delegation_id, detail }) => {
    // Resolve the capability, run IDs and eligible history from the fixed
    // delivery. A model-supplied ID can only narrow what is already visible.
    const records = executionRecords(sample, delegation_id);
    return JSON.stringify({
      tool_records: detail === 'full' ? records : compactRecords(records),
      ...(!records.length && { note: 'No retained tool records in this scope.' }),
    });
  }, {
    name: 'query_agent_messages',
    description: 'After delegate_capability returns, inspect the actual tool calls and results from the last delegation and earlier work by the same Capability. Reads retained execution history only. It cannot rerun work or check live state.',
    schema: z.object({
      delegation_id: z.string().min(1).optional().describe(
        'Limit to one delivery.scope.delegationId. Omit to see earlier and latest records grouped separately.'),
      detail: z.enum(['compact', 'full']).optional().describe(
        'Compact records by default. Full includes the original calls, IDs and complete tool results.'),
    }).strict(),
  });
}

// The native LangChain agent still validates tool batches, runs these calls,
// and decides whether to answer, inspect further, edit the queue or delegate.
export function createSupervisorWorkTools(...args: Parameters<typeof nativeTools>) {
  // The historical experiment controls this tool in every arm, including the no-lookup baseline.
  const { queryAgentMessages: _nativeLookup, ...tools } = nativeTools(...args);
  const study = lookup.getStore();
  if (!study) return tools;
  const extra = study.arm === 'A' ? { queryAgentMessages: historyTool(study.sample) }
    : searchTools(study.sample, study.arm);
  return { ...tools, ...extra };
}
