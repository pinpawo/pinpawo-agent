import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { recoverCapabilityError } from '../runtime/capabilityError';
import { Command, StateGraph, START, END } from '@langchain/langgraph';
import { createRunSupervisorAgent } from './agent';
import { OrchestratorState, type OrchestratorStateType } from '../state';
import { randomUUID } from 'node:crypto';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { RunSupervisorInput, RunSupervisorResult, RunSupervisorRunner } from './runner';
import { supervisorWorkMessages } from './workMessages';
import { z } from 'zod';
import { createCapabilityExecutionMessage, type CapabilityExecutionResultRecord } from '../executionMessages';
import { workQueueChangeSchema } from '../../workQueue/queue';
import { delegateCapabilitySchema, type DelegateCapabilityArgs, type PendingDelegation, type WorkItemInput } from './protocol';
import { createSupervisorQueue, supervisorSnapshot, runSupervisorStateSchema, type RunSupervisorState } from './state';
import { delegationMessages, selectDelegation } from './tools/delegateCapabilityTool';

/** Test/eval projection only; production tools own and validate their own schemas. */
export function parseSupervisorControl(call: { name: string; args: unknown }) {
  switch (call.name) {
    case 'list_work': return { name: call.name, args: z.object({}).strict().parse(call.args) };
    case 'update_plan': return { name: call.name, args: workQueueChangeSchema.parse(call.args) };
    case 'delegate_capability': return { name: call.name, args: delegateCapabilitySchema.parse(call.args) };
    default: throw new Error(`Unknown Supervisor tool: ${call.name}`);
  }
}
export type ScriptedSupervisorControl = ReturnType<typeof parseSupervisorControl>;

/** A fixture explicitly names the ID or zero-based position it wants to dispatch after a queue edit. */
export type ScriptedSupervisorDecision = (ScriptedSupervisorControl | { reply: string }) & {
  delegate?: number | string;
  reply?: string;
  capabilityDisclosure?: RunSupervisorInput['capabilityDisclosure'];
};
export type ScriptedSupervisorRunner = {
  invoke(input: RunSupervisorInput, config?: RunnableConfig): Promise<ScriptedSupervisorDecision>;
};

export const supervisorPlanViewSchema = z.object({ items: runSupervisorStateSchema.shape.plan });

export function currentPlanWorkForFixture(plan: Pick<RunSupervisorState, 'plan'>, briefing?: string): DelegateCapabilityArgs {
  const pending = plan.plan.filter(item => item.status === 'pending');
  if (pending.length !== 1) throw new Error('Scripted delegation requires an unambiguous pending item.');
  return { item: pending[0].id, ...(briefing !== undefined && { briefing }) };
}

/** Select by objective from the most recent checklist visible to the model. */
export function visibleItems(messages: readonly BaseMessage[]) {
  for (const message of [...messages].reverse()) {
    let content;
    if (ToolMessage.isInstance(message) && message.status !== 'error'
      && ['list_work', 'update_plan'].includes(message.name ?? '')) {
      content = message.text;
    } else if (HumanMessage.isInstance(message) && message.id?.startsWith('supervisor-progress:')) {
      content = message.text.slice('Active work: '.length);
    } else continue;
    return supervisorPlanViewSchema.parse(JSON.parse(content)).items;
  }
  throw new Error('Scripted delegation requires a visible checklist.');
}

export function planWorkForFixture(messages: readonly BaseMessage[], task: WorkItemInput, briefing?: string): DelegateCapabilityArgs {
  const plan = visibleItems(messages).filter(item => item.capability === task.capability && item.objective === task.objective);
  return currentPlanWorkForFixture({ plan }, briefing);
}

type ScriptedStep = ScriptedSupervisorControl | { reply: string }
  | ((state: Pick<RunSupervisorState, 'plan'>) => ScriptedSupervisorControl);

function scriptedSupervisorDecisions(decision: ScriptedSupervisorDecision) {
  const decisions: ScriptedStep[] = [];
  if ('name' in decision) decisions.push(decision);
  const { delegate, reply } = decision;
  if (delegate !== undefined) {
    decisions.push(({ plan }) => {
      const item = typeof delegate === 'string' ? delegate : plan.filter(task => task.status !== 'superseded')[delegate]?.id;
      if (!item) throw new Error('Scripted item is missing from the checklist.');
      return { name: 'delegate_capability', args: { item, briefing: 'Execute the selected objective.' } };
    });
  }
  if (reply !== undefined) decisions.push({ reply });
  return decisions;
}

type ScriptedPlanResult = RunSupervisorResult & Pick<OrchestratorStateType, 'runPendingDelegation'>;

export function scriptedSupervisorResult(input: RunSupervisorInput, decision: ScriptedSupervisorDecision): ScriptedPlanResult {
  return scriptedSupervisorSequence(input, scriptedSupervisorDecisions(decision));
}

/** Test-only decisions invoke the same queue transitions and selection as the tools. */
export function scriptedSupervisorSequence(input: RunSupervisorInput,
  decisions: readonly ScriptedStep[]): ScriptedPlanResult {
  const id = `scripted:${randomUUID()}`;
  const messages: BaseMessage[] = [];
  const queue = createSupervisorQueue(input.state, input.runId);
  let handoff: PendingDelegation | null = null;
  for (const step of decisions) {
    const control = typeof step === 'function' ? step(supervisorSnapshot(input, queue)) : step;
    if (!('name' in control)) {
      messages.push(new AIMessage({ id: `${id}:reply`, content: control.reply }));
      continue;
    }
    const callId = `${id}:${messages.length}`;
    const request = new AIMessage({ id: `request:${callId}`, content: '',
      tool_calls: [{ id: callId, name: control.name, args: control.args, type: 'tool_call' }] });
    messages.push(request);
    if (control.name === 'delegate_capability') {
      handoff = selectDelegation(queue.select(control.args.item), control.args.briefing, input, callId);
    } else {
      const items = control.name === 'update_plan' ? queue.apply(control.args) : queue.list();
      messages.push(new ToolMessage({ name: control.name, tool_call_id: callId, content: JSON.stringify({ items }) }));
    }
  }
  return { runSupervisorState: supervisorSnapshot(input, queue), capabilityDisclosure: input.capabilityDisclosure,
    runPendingDelegation: handoff,
    messages: handoff
      ? delegationMessages(input.runId, messages, handoff.toolCallId)
      : supervisorWorkMessages(input.runId, messages) };
}

/** Script only model outputs; real agent tools and parent handoff perform all state changes. */
export function withScriptedDelegation(runner: ScriptedSupervisorRunner): RunSupervisorRunner {
  return { invoke: async (input, config) => {
    const decision = await runner.invoke(input, config);
    const responses = scriptedSupervisorDecisions(decision);
    class ScriptedModel extends BaseChatModel {
      _llmType() { return 'scripted-supervisor'; }
      bindTools() { return this; }
      async _generate(): Promise<never> { throw new Error('Scripted model uses explicit responses.'); }
      async invoke(modelInput: Parameters<BaseChatModel['invoke']>[0]) {
        let response = responses.shift();
        if (!response) throw new Error('Unexpected Supervisor model turn.');
        if (typeof response === 'function') {
          const messages = ScriptedModel._convertInputToPromptValue(modelInput).toChatMessages();
          response = response({ plan: visibleItems(messages) });
        }
        return !('name' in response) ? new AIMessageChunk(response.reply)
          : new AIMessageChunk({ content: '', tool_calls: [{ id: `scripted:${randomUUID()}`, name: response.name, args: response.args }] });
      }
    }
    return createRunSupervisorAgent({ model: new ScriptedModel({}) }).invoke({ ...input,
      capabilityDisclosure: decision.capabilityDisclosure ?? input.capabilityDisclosure }, config);
  } };
}

/** Real native parent graph for decision-only tests/evals; Capability is deliberately not executed. */
export function createRunSupervisorProbe(params: Parameters<typeof createRunSupervisorAgent>[0]): {
  invoke(input: RunSupervisorInput, config?: RunnableConfig): Promise<ScriptedPlanResult>;
} {
  const runner = createRunSupervisorAgent(params);
  return { invoke: async (input, config) => {
    const capture = tool(() => new Command({ update: {} }), {
      name: 'delegate_capability', description: 'Capture valid selected work without executing Capability.', schema: delegateCapabilitySchema,
    });
    const graph = new StateGraph(OrchestratorState)
      .addNode('runSupervisor', async (_state, runtime) => {
        const result = await runner.invoke({ ...input, state: _state.runSupervisorState,
          messages: [...input.messages, ..._state.messages] }, runtime);
        return new Command({ update: { messages: result.messages, runSupervisorState: result.runSupervisorState,
          runCapabilityDisclosure: result.capabilityDisclosure }, goto: END });
      }, { ends: ['capability', 'parallel', END] })
      .addNode('parallel', () => ({}))
      .addEdge('parallel', END)
      .addNode('capability', new ToolNode<typeof OrchestratorState.State>([capture], { handleToolErrors: false }), {
        ends: ['runSupervisor'],
        errorHandler: (state: typeof OrchestratorState.State, error) => {
          const recovery = recoverCapabilityError(state, error);
          if (recovery) return recovery;
          throw error.error;
        },
      })
      .addEdge(START, 'runSupervisor').addConditionalEdges('capability', state =>
        ToolMessage.isInstance(state.messages.at(-1)) ? 'runSupervisor' : END, ['runSupervisor', END]).compile();
    const result = await graph.invoke({ runId: input.runId,
      runSupervisorState: input.state, runUserRequest: input.userRequest, runCapabilityDisclosure: input.capabilityDisclosure }, config);
    return { messages: result.messages, runSupervisorState: result.runSupervisorState, runPendingDelegation: result.runPendingDelegation,
      capabilityDisclosure: result.runCapabilityDisclosure! };
  } };
}

/** Fixture for an actual returned execution, matching the native tool's result artifact. */
export function capabilityResultMessage(state: Pick<OrchestratorStateType, 'runId' | 'runPendingDelegation'>,
  call: { id: string; workItemId: string; delegationId: string; capability: string; task: string; briefing?: string },
  result: { status: string; delivery: unknown }) {
  const { id, ...input } = call;
  const pending = state.runPendingDelegation;
  if (!pending) throw new Error('A fixture result requires a pending delegation.');
  return createCapabilityExecutionMessage({ callId: id, goal: pending.goal,
    execution: { ...input, briefing: input.briefing ?? pending.briefing },
    result: result as CapabilityExecutionResultRecord,
    metadata: { runId: state.runId } });
}

/** Evaluation convenience; production replies exist only as committed messages. */
export function supervisorReply(result: Pick<RunSupervisorResult, 'messages'>) {
  const last = result.messages.at(-1);
  return AIMessage.isInstance(last) && !last.tool_calls?.length ? last.text : undefined;
}
