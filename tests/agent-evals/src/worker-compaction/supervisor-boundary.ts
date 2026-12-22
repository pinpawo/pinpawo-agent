import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { MemorySaver } from '@langchain/langgraph';
import { createEntryGoal, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import type { cut, Recorded } from './supervisor-cut';
import { restore } from './worker-view-replay';

type Sample = Awaited<ReturnType<typeof cut>>;
export const arms = ['A', 'B', 'C', 'D'] as const;
export type Arm = typeof arms[number];
const judge = 'Judge whether the result meets the user’s request from the information already in context.';
const gap = 'From the results already in context, identify what, if anything, is still missing from the outcome the user requested.';
const conditions = 'A conditional instruction tells you what to do if a situation occurs. Use the evidence to decide whether it occurred.';

export function view(input: BaseMessage[], arm: Arm) {
  const [system, ...body] = input;
  if (arm === 'A') return input;
  assert.ok(SystemMessage.isInstance(system) && system.text.includes(judge));
  const text = system.text.replace(judge, arm === 'C' ? gap + ' ' + conditions : gap);
  const content = Array.isArray(system.content) ? [{ type: 'text' as const, text }] : text;
  // D varies only the position of the existing snapshot, leaving each call with
  // all of its results. Later plan edits still show their fresh status last.
  if (arm === 'D') {
    const call = body.map(m => AIMessage.isInstance(m) && !!m.tool_calls?.length).lastIndexOf(true);
    if (call >= 0 && (body[call] as AIMessage).tool_calls!.every(c => c.name === 'delegate_capability')) {
      const active = body.pop()!;
      assert.ok(active.id?.startsWith('supervisor-progress:'));
      body.splice(call, 0, active);
    }
  }
  return [new SystemMessage({ content }), ...body];
}

// Compare the trace's entire model-facing request, including AI arguments,
// native tool-call IDs, names and responses. Graph-local message IDs are not model input.
export function digest(input: (Recorded | BaseMessage)[]) {
  const rows = input.map(m => {
    const { type, name, content } = m;
    const { tool_calls, invalid_tool_calls, tool_call_id, status } = m as Recorded;
    return [type, name, content, tool_calls, invalid_tool_calls, tool_call_id, status];
  });
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

class BoundaryModel extends BaseChatModel {
  first?: string;
  constructor(private live: BaseChatModel, private arm: Arm, private original: string) { super({}); }
  _llmType() { return 'supervisor-boundary-eval'; }
  async _generate(): Promise<never> { throw new Error('Expected native tool binding'); }
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const bound = this.live.bindTools!(...args);
    return RunnableLambda.from((input: BaseLanguageModelInput, config) => {
      assert.ok(Array.isArray(input) && input.every(BaseMessage.isInstance));
      if (!this.first) assert.equal(digest(input), this.original, 'Unexpected replay input');
      const messages = view(input, this.arm);
      this.first ??= digest(messages);
      return bound.invoke(messages, config);
    });
  }
}

// Restore only the recorded public conversation and Supervisor work. The
// private checkpoint of the original Worker is not part of a model trace.
function snapshot(records: Recorded[]) {
  const context = records.findIndex(m => m.id?.startsWith('supervisor-context:'));
  assert.ok(context > 0);
  const runId = records[context].id!.slice('supervisor-context:'.length);
  const plan = visibleItems([restore(records.at(-1)!)]);
  const idPrefix = plan[0].id.split('-')[0];
  const first = records.find(m => m.delegationId && m.name === 'delegate_capability')!;
  const prior = JSON.parse(first.content).delivery?.scope.runId;
  const messages: BaseMessage[] = [];
  for (const [i, row] of records.entries()) {
    if (!i || i === context || i === records.length - 1) continue;
    if (row.source === 'entry') {
      const goal = row.content.split('<![CDATA[\n')[1].split('\n]]>')[0];
      messages.push(createEntryGoal(runId, goal));
      continue;
    }
    const owner = i < context ? prior : runId;
    const message = restore(row);
    const privateControl = (row.type === 'ai' && !!row.tool_calls?.length && !row.source)
      || (row.type === 'tool' && !row.delegationId);
    setAgentMessageMetadata(message, { runId: owner, ...(privateControl && { lane: 'supervisor' }) });
    if (ToolMessage.isInstance(message) && row.delegationId) {
      const request = messages.find(m => AIMessage.isInstance(m)
        && m.tool_calls?.some(c => c.id === message.tool_call_id)) as AIMessage;
      const args = request.tool_calls!.find(c => c.id === message.tool_call_id)!.args;
      const result = JSON.parse(row.content);
      const artifact = { kind: 'executed', result, execution: {
        capability: 'general', workItemId: args.item, delegationId: row.delegationId,
        task: result.delivery?.task ?? plan.find(p => p.id === args.item)?.objective, briefing: args.briefing ?? '',
      } };
      messages.push(new ToolMessage({ ...message, artifact }));
      continue;
    }
    messages.push(message);
  }
  const count = readCapabilityExecutions(messages).filter(e => e.metadata.runId === runId).length;
  return { runId, messages, runIterationCount: count, runSupervisorState: { runId, idPrefix, plan },
    disclosedCapabilityNames: records[context].content.includes('<none />') ? [] : ['general'] };
}

export async function runBoundary(sample: Sample, arm: Arm, model: BaseChatModel, worker = model) {
  const { task, required, targetPage, initialWrites } = sample;
  const { disclosedCapabilityNames, ...state } = snapshot(sample.messages);
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
  const { registryDigest } = createCapabilityCatalog({ registry });
  const original = digest(sample.messages);
  const act = new BoundaryModel(model, arm, original);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer: model, act, subagent: worker },
    subagentContextWindowTokens: 64000, subagentGenerationReserveTokens: 9500 });
  const config = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  await graph.updateState(config, { ...state, runCapabilityDisclosure: { registryDigest, disclosedCapabilityNames } },
    'delegationBoundary');
  const signal = AbortSignal.timeout(240_000);
  const final = await graph.invoke(null, { ...config, signal }).catch(error => {
    if (signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });
  const history = final ?? (await graph.getState(config)).values;
  const calls = readCapabilityExecutions(history.messages).slice(readCapabilityExecutions(state.messages).length);
  const answer = final?.messages.at(-1)?.text ?? '';
  const score = task.score(answer);
  const current = required.every(value => answer.includes(value));
  assert.ok(act.first);
  return { ...score, original, first: act.first, answer, current, interrupted: !final, targetPage,
    writes: score.effects.length - initialWrites, targetRead: !!targetPage && score.visits.includes(targetPage),
    delegations: calls.length, passed: score.passed && current };
}
