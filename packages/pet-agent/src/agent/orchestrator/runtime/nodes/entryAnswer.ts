import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { isDeepStrictEqual } from 'node:util';
import { Command, END, START, StateGraph, isCommand, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import {
  ENTRY_ROUTING_LANE,
  createEntryGoal,
  isPublicConversationMessage,
  stampAgentMessageCreatedAt,
  setAgentMessageMetadata,
} from '../../../messages';
import type { RunSupervisorState } from '../../runSupervisor/state';
import { escapeXmlAttribute, indentXmlBlock, xmlTextBlock } from '../../../../prompts/xml';
import { isToolCallContentBlock } from '../../../../utils/messages';
import { invokeOrchestratorModel } from '../../modelInvocation';
import { selectEntryAnswerMessages } from '../../messageViews';
import { buildEntryAnswerSystemPrompt } from '../../prompts';
import { OrchestratorState, type OrchestratorStateType } from '../../state';
import type { OrchestratorConfig } from '../../types';
import { createCapabilityCatalog } from '../../runSupervisor/capabilityCatalog';
import { createCapabilityRoutingManifest } from '../../runSupervisor/routingManifest';
import { buildCapabilityRoutingManifest } from '../../prompts/capabilityRoutingManifest';
import { getInvokeOptions, getInvokeRegistry } from '../config';
import { getAgentRuntimeContext } from '../../../../runtime/context';
import { buildInvocationHintContext } from '../../../../prompts/invocationHint';
import { withReplyDeliverables } from '../../replyDeliverables';

export const PLAN_REQUEST_TOOL_NAME = 'plan_request';

export const MAX_PLAN_REQUEST_GOAL_CHARS = 2_000;

function currentUserRequest(messages: BaseMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!HumanMessage.isInstance(message) || !isPublicConversationMessage(message)) continue;
    const text = typeof message.content === 'string' ? message.content : message.text;
    if (text.trim()) return text;
    break;
  }
  throw new Error('Entry Answer requires a current HumanMessage.');
}

function entryRoutingMetadata(runId: string) {
  return { lane: ENTRY_ROUTING_LANE, runId };
}

// ToolNode turns validation and execution errors into ordinary tool receipts.
// They belong to Entry even when its next turn answers directly and returns to Root.
class EntryRoutingToolNode extends ToolNode<OrchestratorStateType> {
  protected override async runTool(call: ToolCall, config: LangGraphRunnableConfig, state: OrchestratorStateType) {
    const result = await super.runTool(call, config, state);
    if (!isCommand(result)) setAgentMessageMetadata(result, entryRoutingMetadata(state.runId));
    return result;
  }
}

function entryHandoff(
  runtime: ToolRuntime<OrchestratorStateType>,
  goal: string | undefined,
  update: Partial<Pick<OrchestratorStateType, 'runSupervisorState'>> = {},
) {
  const last = runtime.state.messages.at(-1);
  if (!AIMessage.isInstance(last) || last.tool_calls?.length !== 1 || last.tool_calls[0].id !== runtime.toolCallId) {
    throw new Error('Entry routing requires one exclusive tool call.');
  }
  const confirmation = setAgentMessageMetadata(new ToolMessage({
    name: last.tool_calls[0].name, tool_call_id: runtime.toolCallId,
    content: 'Request handed to Supervisor.',
  }), entryRoutingMetadata(runtime.state.runId));
  const messages: BaseMessage[] = [last, confirmation];
  // An implicit continuation leaves the most recent goal in place.
  if (goal) {
    const original = currentUserRequest(runtime.state.messages);
    messages.push(createEntryGoal(runtime.state.runId, original.trim() === goal ? original : goal));
  }
  return new Command({
    graph: Command.PARENT,
    update: { ...update, messages },
    goto: 'runSupervisor',
  });
}

export function createContinueTool() {
  return tool(async ({ goal }: { goal?: string }, runtime: ToolRuntime<OrchestratorStateType>) => {
    const saved = runtime.state.runSupervisorState;
    if (!saved.plan.some((task) => task.status === 'pending')) {
      throw new Error('No unfinished plan is available to continue.');
    }
    // Choosing to continue adopts the saved plan into this run, so Supervisor
    // enters at a boundary over facts it now owns rather than re-entering.
    return entryHandoff(runtime, goal, {
      runSupervisorState: { ...saved, runId: runtime.state.runId },
    });
  }, {
    name: 'continue',
    description: 'Continue the unfinished tasks in the current plan. Use it only when the user is resuming unfinished work in the saved plan.',
    schema: z.object({
      goal: z.string().trim().min(1).max(MAX_PLAN_REQUEST_GOAL_CHARS).optional()
        .describe('Fill in only when the user adjusted the goal or scope while continuing: combine the original goal with what the user said this time and write the complete updated goal, in the output language the user asked for if they named one. Omit it to keep the original goal.'),
    }).strict(),
  });
}

/** Shared by runtime and evaluations. */
export function createPlanRequestTool() {
  return tool(
    async ({ goal }: { goal: string }, runtime: ToolRuntime<OrchestratorStateType>) => {
      // A new request starts from an empty checklist.
      return entryHandoff(runtime, goal, {
        runSupervisorState: { runId: null, plan: [] },
      });
    },
    {
      name: PLAN_REQUEST_TOOL_NAME,
      description: 'Create an execution plan for the user\'s current goal.',
      schema: z.object({
        goal: z.string().trim().min(1).max(MAX_PLAN_REQUEST_GOAL_CHARS)
          .describe('The goal the user currently wants to achieve. State it clearly using the conversation context, keep the user\'s requirements, and do not widen the task scope yourself. Write it in the output language the user asked for if they named one; otherwise, in the language of their request.'),
      }).strict(),
    },
  );
}

export function createDelegateOnceTool() {
  return tool(async ({ objective }: { objective: string }, runtime: ToolRuntime<OrchestratorStateType>) => {
    // A bounded request can amend or extend the current checklist.
    return entryHandoff(runtime, objective);
  }, {
    name: 'delegate_once',
    description: 'Send a bounded request for execution. The Supervisor manages it on the current checklist.',
    schema: z.object({
      objective: z.string().trim().min(1).max(MAX_PLAN_REQUEST_GOAL_CHARS)
        .describe('The outcome to deliver now, with the user’s constraints and requested output language. Do not include work the user left for another turn.'),
    }).strict(),
  });
}

/** Shared by runtime and Entry evaluations. */
export function createEntryRoutingTools() {
  return [createPlanRequestTool(), createContinueTool(), createDelegateOnceTool()];
}

// Entry routes by the work visible to the user. Only Supervisor needs item IDs.
export function entryPlanMessage(state: RunSupervisorState, runId?: string) {
  const origin = !state.runId && state.plan.length === 0 ? 'none'
    : state.runId && state.runId === runId ? 'current_run'
    : 'previous_run';
  const items = state.plan.filter(item => item.status !== 'superseded');
  const body = items.length > 0
    ? [
        '  <plan>',
        ...items.map((item) => [
          `    <item capability="${escapeXmlAttribute(item.capability)}" status="${item.status}">`,
          indentXmlBlock(xmlTextBlock('objective', item.objective), 6),
          '    </item>',
        ].join('\n')),
        '  </plan>',
      ]
    : ['  <none />'];
  return new HumanMessage({
    content: [
      `<supervisor_snapshot role="fact" source="orchestrator_state" trust="read_only" origin="${origin}">`,
      ...body,
      '</supervisor_snapshot>',
    ].join('\n'),
  });
}

/** Drop repeated calls everywhere the message lists them, keeping `kept`. */
function withoutRepeatedCalls(message: AIMessage, kept: ToolCall[]) {
  const ids = new Set(kept.map((call) => call.id));
  const isDropped = (block: unknown) => !ids.has((block as { id?: string }).id);
  const rawCalls = message.additional_kwargs?.tool_calls;
  return new AIMessage({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.filter((block) => !isToolCallContentBlock(block) || !isDropped(block))
      : message.content,
    additional_kwargs: Array.isArray(rawCalls)
      ? { ...message.additional_kwargs, tool_calls: rawCalls.filter((call) => !isDropped(call)) }
      : message.additional_kwargs,
    tool_calls: kept,
  });
}

function entryDecision(response: BaseMessage) {
  if (!AIMessage.isInstance(response)) {
    throw new Error('Entry Answer model must return an AIMessage.');
  }
  // Some providers ignore parallel_tool_calls and repeat one route under
  // different IDs. Collapse identical calls before checking tool availability.
  const calls = response.tool_calls ?? [];
  const distinct = calls.filter((call, index) => calls.findIndex((other) =>
    other.name === call.name && isDeepStrictEqual(other.args, call.args)) === index);
  if (distinct.length > 1) {
    const names = distinct.map((call) => call.name).join(', ');
    throw new Error(`Entry routing requires one tool call, got ${distinct.length} distinct: ${names}.`);
  }
  if (!distinct.length && !response.text.trim()) {
    throw new Error('Entry Answer must reply or request routing.');
  }
  return distinct.length === calls.length ? response : withoutRepeatedCalls(response, distinct);
}

export function createEntryAnswerSubgraph(
  config: Pick<OrchestratorConfig, 'models' | 'entryAnswerToolOptions' | 'defaultCapabilityName'>,
) {
  const tools = createEntryRoutingTools();
  const answerModel = config.models.answer ?? config.models.act;
  if (!answerModel.bindTools) {
    throw new Error('Entry Answer model must support tool binding.');
  }
  // Ask for one routing call. A provider that still returns several distinct
  // calls fails the protocol check below; the hint is not paired with a repair turn.
  const routingOptions: Parameters<NonNullable<typeof answerModel.bindTools>>[1] =
    config.entryAnswerToolOptions ?? { parallel_tool_calls: false };
  const model = answerModel.bindTools(tools, routingOptions);
  const routingTools = new EntryRoutingToolNode(tools);
  const routeNames: string[] = tools.map(tool => tool.name);

  const invokeModel = async (
    state: OrchestratorStateType,
    runnableConfig?: RunnableConfig,
  ) => {
    const history = selectEntryAnswerMessages(state, runnableConfig);
    currentUserRequest(history.messages);
    // Only caller-supplied sections select role-aware goal resolution. The
    // framework's workdir section is independent; empty/absent sections keep
    // the original Entry system prompt on every invocation. Tool descriptions
    // stay neutral in both modes; role boundaries belong to the system prompt.
    const runtimeContext = getAgentRuntimeContext(runnableConfig);
    const hasExternalContext = runtimeContext.systemPromptSections.length > 0;
    const prompt = [buildEntryAnswerSystemPrompt(hasExternalContext)];
    if (hasExternalContext) {
      const catalog = createCapabilityCatalog({
        registry: getInvokeRegistry(runnableConfig),
        allowedCapabilityNames: getInvokeOptions(runnableConfig).allowedCapabilityNames,
      });
      const manifest = createCapabilityRoutingManifest({ catalog, defaultCapabilityName: config.defaultCapabilityName });
      // Read this invocation's registry without adding summaries to history.
      prompt.push(buildCapabilityRoutingManifest(manifest));
    }
    const systemMessage = new SystemMessage(prompt.join('\n\n'));
    const messages = [
      entryPlanMessage(state.runSupervisorState, state.runId),
      ...(runtimeContext.hint ? [new HumanMessage(buildInvocationHintContext(runtimeContext.hint, 'entry'))] : []),
      ...history.messages,
    ];
    const decide = async (feedback?: [AIMessage, ToolMessage]) => {
      const response = await invokeOrchestratorModel(model, {
        systemMessage,
        messages: feedback ? [...messages, ...feedback] : messages,
        history: feedback ? [...state.messages, ...feedback] : state.messages,
      }, runnableConfig);
      return entryDecision(response);
    };
    let committed = await decide();
    const call = committed.tool_calls?.[0];
    if (call && !routeNames.includes(call.name)) {
      // A normal subgraph return publishes its messages to Root. Keep this
      // pair local to one correction and reserve its call ID on the retry.
      const feedback = new ToolMessage({
        name: call.name, tool_call_id: call.id!, status: 'error',
        content: 'This tool is unavailable at Entry. Choose one of the available tools, or answer directly.',
      });
      runnableConfig?.signal?.throwIfAborted();
      committed = await decide([committed, feedback]);
      const retry = committed.tool_calls?.[0];
      if (retry && !routeNames.includes(retry.name)) {
        throw new Error(`Entry routing failed after one correction. Tool "${retry.name}" is unavailable at Entry.`);
      }
    }
    if (!committed.tool_calls?.length) {
      // Capture acceptance while this run's plan is available; later projections
      // read the reply itself rather than reinterpreting a future plan snapshot.
      committed = withReplyDeliverables(committed, state.messages, state.runSupervisorState, state.runId);
    }
    const metadata = committed.tool_calls?.length ? entryRoutingMetadata(state.runId) : { runId: state.runId };
    return { messages: [setAgentMessageMetadata(stampAgentMessageCreatedAt(committed), metadata)] };
  };

  return new StateGraph(OrchestratorState)
    .addNode('model', invokeModel)
    .addNode('tools', routingTools)
    .addEdge(START, 'model')
    .addConditionalEdges('model', toolsCondition, {
      tools: 'tools',
      [END]: END,
    })
    .addEdge('tools', 'model')
    .compile({ name: 'entryAnswer' });
}
