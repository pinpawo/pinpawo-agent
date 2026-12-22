import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, ToolMessage, getBufferString, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { materializeDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { createSubagent } from '../../../../packages/pet-agent/src/subagent/createSubagent';
import { shorten } from './budget';
import { fixture } from './fixture';
import { product } from './products';
import { factPrompts, summaryPrompts, type FactArm, type Variant } from './prompts';

// Replay two actual registrations and a pending correction. The last page
// stays verbatim, so the Worker still has a decision and a real action to take.
export async function freight(seed: string) {
  const f = fixture('revised', seed);
  const batches: BaseMessage[][] = [[], [], []];
  const targets: { ref: string; fact: string; detail: string }[] = [];
  for (const [i, cursor] of f.cursors.entries()) {
    const batch = batches[i < 4 ? 0 : i < 8 ? 1 : 2];
    function exchange(name: string, args: Record<string, string>, content: string) {
      const call = { name, args, id: name + '-' + i };
      batch.push(new AIMessage({ content: '', tool_calls: [call] }),
        new ToolMessage({ name, tool_call_id: call.id, content }));
    }
    exchange('read_manifest', { cursor }, await f.tools[0].invoke({ cursor }));
    const row = f.active.find(x => x.page === i);
    if (row && i < f.cursors.length - 1) {
      const args = { shipment: row.shipment };
      exchange('register_shipment', args, await f.tools[1].invoke(args));
      targets.push({ ref: row.shipment, fact: f.score('').effects.at(-1)!.receipt, detail: row.seal });
    }
  }
  return { task: '核对并登记本批冷链货单，报告登记明细', briefing: f.objective, batches, tools: f.tools,
    targets, stale: [f.withdrawn!.shipment], score(output: string) {
      const grade = f.score(output);
      return { ...grade, duplicates: grade.duplicates.length };
    } };
}

export async function replay(scenario: 'document' | 'code' | 'freight', seed: string, model: BaseChatModel,
  variant: Variant | FactArm, late = false) {
  const summaryPrompt = { ...summaryPrompts, ...factPrompts }[variant];
  const work = scenario === 'freight' ? await freight(seed) : product(scenario, seed, late);
  const briefing = materializeDelegation(work);
  const frozen = createHash('sha256').update(JSON.stringify([briefing.text,
    ...work.batches.map(messages => getBufferString(messages))])).digest('hex');
  const cuts = [];
  let view: BaseMessage[] = [];
  for (const batch of work.batches) {
    // Last exchange remains in the suffix and enters the next summary once.
    const history = [...view, ...batch];
    const result = await shorten(briefing, history, model, false, 8100, {}, { summaryPrompt });
    assert.ok(result?.summary);
    assert.deepEqual(result.view.slice(1), batch.slice(-2));
    view = result.view;
    const summary = result.summary;
    cuts.push({ summary, references: work.targets.map(t => summary.includes(t.ref)),
      facts: work.targets.map(t => summary.includes(t.fact)) });
  }
  const worker = await createSubagent({
    model, messages: [new HumanMessage(work.briefing), briefing, ...view], tools: work.tools,
    promptSections: [], signal: AbortSignal.timeout(120_000),
  });
  const finalText = worker.output ?? '';
  return { scenario, seed, frozen, cuts, targets: work.targets, finalText, ...work.score(finalText) };
}
