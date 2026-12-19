import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { recoverCapabilityError } from '../runtime/capabilityError';
import { Command, StateGraph, START, END } from '@langchain/langgraph';
import { createRunSupervisorAgent } from './agent';
import { OrchestratorState, type OrchestratorStateType } from '../state';
import { setAgentMessageMetadata } from '../../messages';
import { randomUUID } from 'node:crypto';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { RunSupervisorInput, RunSupervisorResult, RunSupervisorRunner } from './runner';
import { supervisorWorkMessages } from './workMessages';
import { renderCurrentWorkItem } from './workProgress';
import { createCapabilityExecutionMessage, type CapabilityExecutionResultRecord } from '../executionMessages';
import { supervisorControlContext } from './input';
import { submitWorkPlan } from './tools/submitWorkTool';
import { adjustPlan } from './tools/adjustPlanTool';
import { reviewCurrent, reviewCurrentSchema } from './tools/reviewCurrentTool';
import { adjustPlanSchema, delegateCapabilitySchema, submitWorkSchema, type DelegateCapabilityArgs, type PendingDelegation, type WorkItemInput } from './protocol';
import { currentSupervisorTask, runSupervisorStateSchema, type RunSupervisorState } from './state';
import { delegationMessages, selectDelegation } from './tools/delegateCapabilityTool';

/** Test/eval projection only; production tools own and validate their own schemas. */
export function parseSupervisorControl(call: { name: string; args: unknown }) {
  switch (call.name) {
    case 'submit_work': return { name: call.name, args: submitWorkSchema.parse(call.args) };
    case 'adjust_plan': return { name: call.name, args: adjustPlanSchema.parse(call.args) };
    case 'review_current': return { name: call.name, args: reviewCurrentSchema.parse(call.args) };
    case 'delegate_capability': return { name: call.name, args: delegateCapabilitySchema.parse(call.args) };
    default: throw new Error(`Unknown Supervisor tool: ${call.name}`);
  }
}
export type ScriptedSupervisorControl = ReturnType<typeof parseSupervisorControl>;

/** Compact notation for Plan fixtures; independent fixtures script the actual model turns. */
export type ScriptedSupervisorDecision = (ScriptedSupervisorControl | { name: 'review_current'; args: { completed?: boolean; reason: string; reply?: string } } | { reply: string }) & {
  capabilityDisclosure?: RunSupervisorInput['capabilityDisclosure'];
};
export type ScriptedSupervisorRunner = {
  invoke(input: RunSupervisorInput, config?: RunnableConfig): Promise<ScriptedSupervisorDecision>;
};

export const supervisorPlanViewSchema = runSupervisorStateSchema.pick({ runId: true, plan: true });

export function currentPlanWorkForFixture(plan: Pick<RunSupervisorState, 'plan'>, briefing?: string): DelegateCapabilityArgs {
  if (!currentSupervisorTask(plan)) throw new Error('Scripted delegation requires a pending plan item.');
  return briefing === undefined ? {} : { briefing };
}

/** Check the current Plan work visible to a scripted model before issuing the delegation. */
export function planWorkForFixture(messages: readonly BaseMessage[], task: WorkItemInput, briefing?: string): DelegateCapabilityArgs {
  for (const message of [...messages].reverse()) {
    let matchesCurrent: boolean;
    if (ToolMessage.isInstance(message) && message.status !== 'error'
      && ['submit_work', 'adjust_plan', 'review_current'].includes(message.name ?? '')) {
      let payload;
      try {
        payload = JSON.parse(message.text);
      } catch {
        continue;
      }
      const parsed = supervisorPlanViewSchema.safeParse(payload?.plan);
      if (!parsed.success) continue;
      const item = currentSupervisorTask(parsed.data);
      matchesCurrent = item?.capability === task.capability && item.objective === task.objective;
    } else if (HumanMessage.isInstance(message) && message.id?.startsWith('supervisor-progress:')) {
      matchesCurrent = `\n${message.text}\n`.includes(`\n${renderCurrentWorkItem(task)}\n`);
    } else {
      continue;
    }
    if (!matchesCurrent) {
      throw new Error(`Expected ${task.capability}: ${task.objective} to be the current plan item.`);
    }
    return briefing === undefined ? {} : { briefing };
  }
  throw new Error('Scripted delegation requires visible current plan work.');
}

/** The shorthand models a second, explicit tool call after reading the plan tool's result. */
function delegateCurrent(plan: Pick<RunSupervisorState, 'plan'>): ScriptedSupervisorControl {
  return { name: 'delegate_capability', args: currentPlanWorkForFixture(plan, 'Execute the current objective.') };
}

type ScriptedStep = ScriptedSupervisorControl | { reply: string } | ((state: RunSupervisorState) => ScriptedSupervisorControl);

/** Compact scenario shorthand; explicit sequence fixtures can choose every model step. */
function scriptedSupervisorDecisions(decision: ScriptedSupervisorDecision) {
  const decisions: ScriptedStep[] = [];
  let reply: string | undefined;
  if ('reply' in decision) reply = decision.reply;
  else if (decision.name === 'review_current') {
    if (decision.args.completed !== undefined) decisions.push({ name: 'review_current', args: {
      completed: decision.args.completed, reason: decision.args.reason,
    } });
    reply = 'reply' in decision.args ? decision.args.reply : undefined;
    if (!reply) {
      decisions.push(delegateCurrent);
    }
  } else {
    if (decision.name === 'submit_work' && decision.args.source !== 'plan') {
      throw new Error('Scripted plan controls require a plan submission.');
    }
    decisions.push(decision);
    if (decision.name !== 'delegate_capability') decisions.push(delegateCurrent);
  }
  if (reply !== undefined) decisions.push({ reply });
  return decisions;
}

type ScriptedPlanResult = Extract<RunSupervisorResult, { work: 'plan' }> & Pick<OrchestratorStateType, 'runPendingDelegation'>;

export function scriptedSupervisorResult(input: RunSupervisorInput, decision: ScriptedSupervisorDecision): ScriptedPlanResult {
  return scriptedSupervisorSequence(input, scriptedSupervisorDecisions(decision));
}

/** Test-only decisions invoke the same transitions as tools; no transcript replay. */
export function scriptedSupervisorSequence(input: RunSupervisorInput,
  decisions: readonly ScriptedStep[]): ScriptedPlanResult {
  if (input.work !== 'plan') throw new Error('Scripted plan controls require Plan input.');
  const id = `scripted:${randomUUID()}`;
  const messages: BaseMessage[] = [];
  const context = supervisorControlContext(input);
  let state = input.state;
  let handoff: PendingDelegation | null = null;
  let reply: string | undefined;
  for (const step of decisions) {
    const control = typeof step === 'function' ? step(state) : step;
    if ('reply' in control) {
      reply = control.reply;
      continue;
    }
    const callId = `${id}:${messages.length}`;
    const current = { ...context, state };
    if (control.name === 'submit_work') {
      if (control.args.source !== 'plan') throw new Error('Scripted plan controls require a plan submission.');
      state = submitWorkPlan(current, control.args, callId, state);
    } else if (control.name === 'adjust_plan') {
      state = adjustPlan(current, control.args, callId, state);
    } else if (control.name === 'review_current') state = reviewCurrent(current, control.args);
    const request = new AIMessage({ id: `request:${callId}`, content: '',
      tool_calls: [{ id: callId, name: control.name, args: control.args, type: 'tool_call' }] });
    handoff = control.name === 'delegate_capability'
      ? selectDelegation(control.args, { runSupervisorState: state, independentWork: null }, input, callId)
      : null;
    if (handoff) messages.push(request);
    else messages.push(request, new ToolMessage({ name: control.name, tool_call_id: callId, content: 'Scenario tool result.' }));
  }
  if (reply !== undefined) messages.push(new AIMessage({ id: `${id}:reply`, content: reply }));
  return { work: 'plan', runSupervisorState: state, capabilityDisclosure: input.capabilityDisclosure,
    runPendingDelegation: handoff,
    messages: handoff
      ? delegationMessages(context, messages, handoff.toolCallId)
      : supervisorWorkMessages(context, messages) };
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
          const receipt = ScriptedModel._convertInputToPromptValue(modelInput).toChatMessages().at(-1);
          const plan = ToolMessage.isInstance(receipt) && receipt.status !== 'error'
            && ['submit_work', 'adjust_plan', 'review_current'].includes(receipt.name ?? '')
            ? JSON.parse(receipt.text).plan : input.state;
          response = response(plan);
        }
        return 'reply' in response ? new AIMessageChunk(response.reply)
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
    if (input.work !== 'plan') throw new Error('Plan probe requires Plan input.');
    const capture = tool(() => new Command({ update: {} }), {
      name: 'delegate_capability', description: 'Capture valid selected work without executing Capability.', schema: delegateCapabilitySchema,
    });
    const graph = new StateGraph(OrchestratorState)
      .addNode('runSupervisor', async (_state, runtime) => {
        const result = await runner.invoke({ ...input, state: _state.runSupervisorState,
          messages: [...input.messages, ..._state.messages] }, runtime);
        if (result.work !== 'plan') throw new Error('Plan probe expected a Plan response.');
        return new Command({ update: { messages: result.messages, runSupervisorState: result.runSupervisorState,
          runCapabilityDisclosure: result.capabilityDisclosure }, goto: END });
      }, { ends: ['capability', END] })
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
    return { work: 'plan', messages: result.messages, runSupervisorState: result.runSupervisorState, runPendingDelegation: result.runPendingDelegation,
      capabilityDisclosure: result.runCapabilityDisclosure! };
  } };
}

/** Fixture for an actual returned execution, matching the native tool's result artifact. */
export function capabilityResultMessage(state: Pick<OrchestratorStateType, 'runId' | 'runPendingDelegation'>,
  call: { id: string; workItemId: string; independent?: true; delegationId: string; capability: string; task: string; briefing?: string },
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
