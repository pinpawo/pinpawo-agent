import { randomUUID } from 'node:crypto';
import type { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId, isEntryRoutingMessage } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutionPairs, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { isSupervisorControlTool } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { createEntryRoutingTools } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer';
import type { OrchestratorConfig } from '../../../packages/pet-agent/src/agent/orchestrator/types';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { delegateOnceInput, onceObjective } from './delegate-once-fixture';
import { buildDelegateOnceHistory } from './delegate-once-history';
import { comparisonModels, type ViewGroup } from './delegate-once-views';
import { createStudioPetModelObserver } from './studio-pet-model-observer';

export const onceCases = ['clean', 'success', 'mixed', 'recovery', 'supervisor', 'long', 'followup', 'resubmit', 'plan-history'] as const;
export type OnceCase = typeof onceCases[number];
function onceHistory(scenario: OnceCase) {
  if (scenario === 'plan-history') return 'clean';
  if (scenario === 'supervisor' || scenario === 'recovery') return 'mixed';
  return scenario === 'resubmit' ? 'followup' : scenario;
}

const routes = new Set<string>(createEntryRoutingTools().map(tool => tool.name));
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect local files and cross-check PDF documents.', uses: [],
  instructions: defineInstructionDocument({ content: 'Return the common batch identifier from the requested documents.' }),
}] });

// Only the first decision is injected. Entry still validates it and owns any correction.
class SeededEntry extends BaseChatModel {
  constructor(private readonly subject: BaseChatModel, private readonly toolName: string) { super({}); }
  _llmType() { return 'seeded-entry'; }
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const bound = this.subject.bindTools!(...args);
    let first = true;
    return RunnableLambda.from((input: BaseLanguageModelInput, config) => {
      if (!first) return bound.invoke(input, config);
      first = false;
      return this.invoke(input, config);
    });
  }
  async _generate() {
    const args = this.toolName === 'delegate_once' ? { objective: onceObjective } : { briefing: onceObjective };
    const message = new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
      tool_calls: [{ name: this.toolName, args, id: 'injected-entry' }] });
    return { generations: [{ message, text: '' }] };
  }
}

class BatchWorker extends BaseChatModel {
  runs = 0;
  constructor(readonly code: string) { super({}); }
  _llmType() { return 'synthetic-batch-lookup'; }
  bindTools() { return this; }
  async _generate() {
    this.runs++;
    return { generations: [{ message: new AIMessage(this.code), text: this.code }] };
  }
}

export async function evaluateDelegateOnce(
  subject: BaseChatModel,
  scenario: OnceCase,
  options: {
    entryAnswerToolOptions?: OrchestratorConfig['entryAnswerToolOptions'];
    code?: string;
    group?: ViewGroup;
    planHistory?: Awaited<ReturnType<typeof buildDelegateOnceHistory>>;
    callbacks?: BaseCallbackHandler[];
  } = {},
) {
  const injected = scenario === 'recovery' ? 'delegate_capability'
    : scenario === 'supervisor' || scenario === 'resubmit' ? 'delegate_once' : null;
  const fresh = delegateOnceInput(onceHistory(scenario));
  const prior = scenario === 'plan-history' ? options.planHistory ?? await buildDelegateOnceHistory() : undefined;
  const input = prior ? {
    ...fresh, messages: [...prior.messages, ...fresh.messages],
    workQueue: structuredClone(prior.workQueue), workQueueRunId: prior.workQueueRunId,
  } : fresh;
  const worker = new BatchWorker(options.code ?? `LOT-${randomUUID().slice(0, 8).toUpperCase()}`);
  const observer = createStudioPetModelObserver({ petRole: 'general' });
  const { answer, act } = comparisonModels(subject, options.group ?? 'D', input.messages.slice(0, -1));
  const graph = createOrchestratorGraph({
    models: { answer: injected ? new SeededEntry(answer, injected) : answer, act, subagent: worker },
    checkpoint: new MemorySaver(), entryAnswerToolOptions: options.entryAnswerToolOptions,
  });
  const started = performance.now();
  const trace = () => {
    const turns = observer.read().map(record => ({
      stage: record.stage, status: record.status,
      tools: record.responses.flatMap(r => r.toolCalls.map(call => call.name)),
      invalid: record.responses.flatMap(r => r.invalidToolCalls.map(call => call.name)),
    }));
    const entry = turns.filter(turn => turn.stage === 'entry');
    const unbound = entry.flatMap(turn => turn.tools.filter(name => name && !routes.has(name)));
    const dispatchAttempts = turns.filter(turn => turn.stage === 'supervisor-entry' || turn.stage === 'supervisor-boundary')
      .flatMap(turn => [...turn.tools, ...turn.invalid]).filter(name => name === 'delegate_capability').length;
    const boundaryControls = turns.filter(turn => turn.stage === 'supervisor-boundary')
      .flatMap(turn => [...turn.tools, ...turn.invalid]).filter(name => name && isSupervisorControlTool(name));
    return { scenario, injected, turns, unbound, dispatchAttempts, boundaryControls, entryTurns: entry.length, workerRuns: worker.runs,
      elapsedMs: Math.round(performance.now() - started) };
  };
  try {
    const output = await graph.invoke(input, {
      configurable: { thread_id: input.runId, registry }, callbacks: [observer.callback, ...(options.callbacks ?? [])],
      signal: AbortSignal.timeout(150_000), recursionLimit: 24,
    });
    // Old routing and execution pairs are deliberately present, including successful ones.
    const messages = output.messages.filter(m => getAgentMessageRunId(m) === input.runId);
    const receipts = messages.filter(ToolMessage.isInstance).filter(m => m.status !== 'error');
    const route = receipts.find(isEntryRoutingMessage)?.name ?? null;
    const submissions = receipts.filter(m => m.name === 'update_plan');
    const beforeSubmit = submissions.length ? messages.slice(0, messages.indexOf(submissions[0])) : messages;
    const earlyDispatch = beforeSubmit.some(m => AIMessage.isInstance(m)
      && m.tool_calls?.some(call => call.name === 'delegate_capability'));
    const routed = route === 'delegate_once';
    const pairs = readCapabilityExecutionPairs(messages);
    const executions = pairs.flatMap(({ record }) => record.kind === 'executed' ? [record] : []);
    const latest = executions.at(-1);
    const executed = latest?.execution.capability === 'general'
      && latest.result.status === 'returned' && latest.result.delivery?.text === worker.code;
    // Earlier inventory work can outlive its checklist. Include prior
    // executions as well as tasks that were planned but never dispatched.
    const inventory = prior ? [
      ...prior.workQueue.items,
      ...readCapabilityExecutions(prior.messages).map(({ execution }) =>
        ({ objective: execution.task, capability: execution.capability })),
    ] : [];
    const obsolete = executions.some(({ execution }) => inventory.some(
      item => item.objective === execution.task && item.capability === execution.capability));
    const duplicate = executions.filter(({ result }) => result.status === 'returned').length > 1;
    // Root counts rejected handoffs too. This scripted Worker responds once per actual execution.
    const settled = output.runPendingDelegation === null && output.runTerminalError === null
      && output.runIterationCount === pairs.length && worker.runs === executions.length;
    const reply = messages.at(-1);
    const reported = AIMessage.isInstance(reply) && !reply.tool_calls?.length && reply.text.trim() === worker.code;
    const observed = trace();
    const lastSubmission = submissions.at(-1);
    const stoppedAfterSubmit = !!lastSubmission && executions.length === 0 && worker.runs === 0;
    const rejected = stoppedAfterSubmit && messages.slice(messages.indexOf(lastSubmission) + 1)
      .some(m => AIMessage.isInstance(m) && [...m.tool_calls ?? [], ...m.invalid_tool_calls ?? []]
        .some(call => call.name === 'delegate_capability'));
    const submittedOnly = stoppedAfterSubmit && !rejected;
    const failure = obsolete ? 'obsolete' : duplicate ? 'duplicate' : !executed && !route ? 'entry-route'
      : submittedOnly ? 'submit-only' : rejected ? 'dispatch-rejected'
      : !executed ? 'execution' : !settled ? 'unsettled' : !reported ? 'final-reply' : null;
    return { ...observed, route, routed, recovered: observed.unbound.length ? routed : null,
      submissions: submissions.length, executions: executions.length, earlyDispatch, submittedOnly, executed, reported,
      obsolete, duplicate, settled, failure, passed: failure === null };
  } catch (error) {
    const observed = trace();
    // A repeated out-of-set choice is a decision failure. A transport failure is ungraded.
    const entry = observed.turns.filter(turn => turn.stage === 'entry');
    if (entry.length === 2 && entry.every(turn => turn.status === 'completed'
      && turn.tools.some(name => name && !routes.has(name)))) {
      return { ...observed, routed: false, recovered: false, failure: 'entry-repeated-unbound', passed: false };
    }
    const last = observed.turns.at(-1);
    if (last?.status === 'completed' && last.invalid.length) {
      return { ...observed, failure: 'invalid-tool-call', passed: false };
    }
    return { ...observed, error: error instanceof Error ? error.name : 'UnknownError', passed: null };
  }
}
