import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, SystemMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { createRunSupervisorProbe } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { fixture } from './fixture';
import { digest, snapshot } from './supervisor-boundary';
import type { Recorded } from './supervisor-cut';

// Keep the historical Host system message across every decision, including
// after queue edits. Check the reconstructed conversation before the paid call.
class Replay extends BaseChatModel {
  tools?: string;
  constructor(private live: BaseChatModel, private records: Recorded[]) { super({}); }
  _llmType() { return 'delivery-replay'; }
  async _generate(): Promise<never> { throw new Error('Expected native tool binding'); }
  private started = false;
  malformed = false;
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const definitions = args[0].map(t => convertToOpenAITool(t));
    const signature = createHash('sha256').update(JSON.stringify(definitions)).digest('hex');
    this.tools ??= signature;
    assert.equal(signature, this.tools);
    const bound = this.live.bindTools!(...args);
    return RunnableLambda.from(async (input: BaseLanguageModelInput, config) => {
      assert.ok(Array.isArray(input) && input.every(BaseMessage.isInstance));
      assert.ok(SystemMessage.isInstance(input[0]) && this.records[0].type === 'system');
      const messages = [new SystemMessage({ content: this.records[0].content }), ...input.slice(1)];
      if (!this.started) assert.equal(digest(messages), digest(this.records), 'Unexpected replay input');
      this.started = true;
      this.malformed = false;
      const reply = await bound.invoke(messages, config);
      this.malformed = AIMessage.isInstance(reply) && !reply.text.trim() &&
        !reply.tool_calls?.length && !!reply.invalid_tool_calls?.length;
      return reply;
    });
  }
}

export async function followDelivery(model: BaseChatModel, records: Recorded[], seed: string) {
  const task = fixture('multi', seed);
  // Mirror pet-root's two public capabilities without changing its archived
  // input fingerprint. The model-facing catalog is included in the digest.
  const descriptions = ['查阅冷链随货附件，核对货单状态、封签及更正信息。', '办理冷链货单登记并提供登记回执。'];
  const names = ['manifest', 'registry'];
  const registry = compileAgentRegistry({
    toolkits: task.tools.map((tool, i) => ({ name: names[i], description: descriptions[i], tools: [{ tool }] })),
    capabilities: names.map((name, i) => ({ name, description: descriptions[i], uses: [name],
      instructions: defineInstructionDocument({ content: descriptions[i] + '如实报告结果。' }) })),
  });
  const catalog = createCapabilityCatalog({ registry });
  const { runId, messages, runSupervisorState, disclosedCapabilityNames } = snapshot(records);
  const progress = records.at(-1)?.id;
  assert.ok(progress?.startsWith('supervisor-progress:'));
  const replay = new Replay(model, records);
  const result = await createRunSupervisorProbe({ model: replay }).invoke({
    mode: 'boundary', runId, messages, state: runSupervisorState, catalog,
    inputId: progress!.slice('supervisor-progress:'.length),
    capabilityDisclosure: { registryDigest: catalog.registryDigest, disclosedCapabilityNames },
  }, { signal: AbortSignal.timeout(180_000) }).catch(error => {
    // Keep a malformed model decision in the denominator. Do not resample it.
    if (replay.malformed && error instanceof Error &&
        error.message === 'Supervisor must reply or explicitly request execution.') return null;
    throw error;
  });
  if (!result) return { text: '', selected: [], plan: [], malformed: true, tools: replay.tools };
  const last = result.messages.at(-1);
  assert.ok(last && AIMessage.isInstance(last) && replay.tools);
  return { text: last.text, selected: last.tool_calls?.filter(c => c.name === 'delegate_capability') ?? [],
    plan: result.runSupervisorState.plan, tools: replay.tools };
}
