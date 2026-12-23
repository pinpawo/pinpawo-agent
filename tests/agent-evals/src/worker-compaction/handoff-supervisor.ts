import assert from 'node:assert/strict';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { createCapabilityCatalog } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { createRunSupervisorProbe } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { fixture } from './fixture';
import { freightRegistry, snapshot } from './supervisor-boundary';
import type { Recorded } from './supervisor-cut';

// Let real queue edits, lookups and retries run. Stop at the next accepted
// delegation or response, without dispatching any new Worker.
export async function follow(model: BaseChatModel, records: Recorded[], task: ReturnType<typeof fixture>) {
  const { runId, messages, runSupervisorState, disclosedCapabilityNames } = snapshot(records);
  const catalog = createCapabilityCatalog({ registry: freightRegistry(task) });
  const progress = records.at(-1)?.id;
  assert.ok(progress && progress.startsWith('supervisor-progress:'));
  const result = await createRunSupervisorProbe({ model }).invoke({
    mode: 'boundary', runId, messages, state: runSupervisorState, catalog,
    inputId: progress.slice('supervisor-progress:'.length),
    capabilityDisclosure: { registryDigest: catalog.registryDigest, disclosedCapabilityNames },
  }, { signal: AbortSignal.timeout(180_000) });
  const last = result.messages.at(-1);
  assert.ok(last && AIMessage.isInstance(last));
  return {
    text: last.text,
    selected: last.tool_calls?.filter(c => c.name === 'delegate_capability') ?? [],
    plan: result.runSupervisorState.plan,
  };
}
