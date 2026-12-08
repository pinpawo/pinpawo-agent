import { createHash } from 'node:crypto';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { z } from 'zod';

export const delegationInputSchema = z.object({
  workerInvocation: z.object({
    delegationId: z.string(),
    key: z.string(),
    inputIds: z.array(z.string()),
    publicIds: z.array(z.string()),
    includePriorWorkerMessages: z.boolean(),
    priorDeliverableUris: z.array(z.string()),
  }).optional(),
});

export function workerCheckpointConfig<Config extends LangGraphRunnableConfig>(config: Config, contextId: string) {
  const suffix = createHash('sha256').update(contextId).digest('hex').slice(0, 24);
  const namespace = config.configurable?.checkpoint_ns;
  return {
    ...config,
    configurable: { ...config.configurable, checkpoint_ns: [namespace, `worker-${suffix}`].filter(Boolean).join('|') },
  };
}
