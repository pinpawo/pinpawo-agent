import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { isStructuredTool } from '@langchain/core/tools';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { MemorySaver } from '@langchain/langgraph';
import { createEntryGoal, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { buildRunSupervisorAgentSystemPrompt } from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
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
export type Study = 'boundary' | 'role';
// Callbacks captured the original system message but not the bound tools.
const previous: Record<string, string> = {
  capability_details: 'Read additional Capability documentation.',
  list_work: 'Read the queue.',
  update_plan: 'Add work, edit pending items, mark them complete, or remove them. Changes do not dispatch work.',
  delegate_capability: 'Delegate a pending item by its stable queue ID. The result does not mark the item complete.',
};
const judge = 'Judge whether the result meets the user’s request from the information already in context.';
const gap = 'From the results already in context, identify what, if anything, is still missing from the outcome the user requested.';
const conditions = 'A conditional instruction tells you what to do if a situation occurs. Use the evidence to decide whether it occurred.';

export function view(input: BaseMessage[], arm: Arm, study: Study = 'boundary') {
  const [system, ...body] = input;
  if (arm === 'A') return input;
  assert.ok(SystemMessage.isInstance(system) && system.text.includes(judge));
  // Cross the role with the location and wording of the tool contracts.
  // Keep those contracts exactly once in every arm.
  let text: string;
  if (study === 'role') {
    const [role, ...protocol] = system.text.split('\n\n');
    assert.equal(protocol.length, 2);
    text = arm === 'C' ? role : buildRunSupervisorAgentSystemPrompt();
    if (arm === 'B') text = [text, ...protocol].join('\n\n');
  } else {
    text = system.text.replace(judge, arm === 'C' ? gap + ' ' + conditions : gap);
  }
  const content = Array.isArray(system.content) ? [{ type: 'text' as const, text }] : text;
  // D varies only the position of the existing snapshot, leaving each call with
  // all of its results. Later plan edits still show their fresh status last.
  if (study === 'boundary' && arm === 'D') {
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
  tools?: string;
  constructor(private live: BaseChatModel, private arm: Arm, private original: string,
    private recorded: SystemMessage, private study: Study) { super({}); }
  _llmType() { return 'supervisor-boundary-eval'; }
  async _generate(): Promise<never> { throw new Error('Expected native tool binding'); }
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const current = this.study === 'role' && (this.arm === 'C' || this.arm === 'D');
    // This replay predates execution lookup. Keep the recorded tool set in all arms.
    args[0] = args[0].filter(tool => !isStructuredTool(tool) || tool.name !== 'query_agent_messages').map(tool => {
      assert.ok(isStructuredTool(tool) && Object.hasOwn(previous, tool.name));
      return current ? tool : Object.create(tool, { description: { value: previous[tool.name], enumerable: true } });
    });
    const definitions = args[0].map(tool => convertToOpenAITool(tool));
    const signature = createHash('sha256').update(JSON.stringify(definitions)).digest('hex');
    this.tools ??= signature;
    assert.equal(signature, this.tools);
    const bound = this.live.bindTools!(...args);
    return RunnableLambda.from((input: BaseLanguageModelInput, config) => {
      assert.ok(Array.isArray(input) && input.every(BaseMessage.isInstance));
      assert.ok(SystemMessage.isInstance(input[0]));
      const original = [this.recorded, ...input.slice(1)];
      if (!this.first) assert.equal(digest(original), this.original, 'Unexpected replay input');
      const messages = view(original, this.arm, this.study);
      if (this.study === 'role' && this.arm === 'D') assert.equal(digest(messages), digest(input));
      this.first ??= digest(messages);
      return bound.invoke(messages, config);
    });
  }
}

// Restore only the recorded public conversation and Supervisor work. The
// private checkpoint of the original Worker is not part of a model trace.
export function snapshot(records: Recorded[]) {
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
      messages.push(createEntryGoal(i < context ? prior : runId, goal));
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
      // The model sees the receipt address alongside the result. It belongs
      // on the ToolMessage alone when reconstructing the execution artifact.
      const { message_id, ...result } = JSON.parse(row.content);
      assert.ok(message.id);
      assert.equal(message_id, message.id);
      const artifact = { kind: 'executed', result, execution: {
        capability: result.delivery?.scope.lane.slice('capability:'.length)
          ?? plan.find(p => p.id === args.item)?.capability ?? 'general',
        workItemId: args.item, delegationId: row.delegationId,
        task: result.delivery?.task ?? plan.find(p => p.id === args.item)?.objective, briefing: args.briefing ?? '',
      } };
      messages.push(new ToolMessage({ ...message, artifact }));
      continue;
    }
    messages.push(message);
  }
  const count = readCapabilityExecutions(messages).filter(e => e.metadata.runId === runId).length;
  const disclosed = records[context].content.split('<capability_context ')[1] ?? '';
  const disclosedCapabilityNames = Array.from(disclosed.matchAll(/<capability name="([^"]+)">/g), m => m[1]);
  return { runId, messages, runIterationCount: count, workQueueRunId: runId, workQueue: { idPrefix, items: plan }, disclosedCapabilityNames };
}

export function freightRegistry(task: Sample['task']) {
  return compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
}

export async function runBoundary(sample: Sample, arm: Arm, model: BaseChatModel, worker = model, study: Study = 'boundary') {
  const { task, required, targetPage, initialWrites } = sample;
  const { disclosedCapabilityNames, ...state } = snapshot(sample.messages);
  const registry = freightRegistry(task);
  const { registryDigest } = createCapabilityCatalog({ registry });
  const original = digest(sample.messages);
  const act = new BoundaryModel(model, arm, original, new SystemMessage({ content: sample.messages[0].content }), study);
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
  assert.ok(act.first && act.tools);
  return { ...score, original, first: act.first, tools: act.tools, answer, current, interrupted: !final, targetPage,
    writes: score.effects.length - initialWrites, targetRead: !!targetPage && score.visits.includes(targetPage),
    delegations: calls.length, passed: score.passed && current };
}
