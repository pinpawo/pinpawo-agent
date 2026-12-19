import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type ToolCall } from '@langchain/core/messages';
import { Command, GraphRecursionError } from '@langchain/langgraph';
import { createAgent, createMiddleware } from 'langchain';
import { getAgentMessageMetadata, getAgentMessageRunId, stampAgentMessageCreatedAt } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { selectSupervisorMessages } from '../../../packages/pet-agent/src/agent/orchestrator/messageViews';
import { createToolProtocolMiddleware } from '../../../packages/pet-agent/src/agent/orchestrator/modelInvocation';
import { indentXmlBlock, xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml';
import { buildRunSupervisorAgentSystemPrompt, buildRunSupervisorContextInput } from '../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
import { RUN_SUPERVISOR_RECURSION_LIMIT, RUN_SUPERVISOR_STEP_LIMIT_NOTICE } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { mergeCapabilityDisclosure } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure';
import { createSupervisorDocumentReader } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDocuments';
import { createSupervisorControlValidationMiddleware } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware';
import { supervisorControlContext } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/input';
import { pendingDelegationSchema, workItemInputSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createCapabilityRoutingManifest } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/routingManifest';
import type { RunSupervisorRunner } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { acceptanceGoal, planGoal, supervisorAgentStateSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { delegationMessages } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool';
import { createSupervisorCapabilityDetailsTool } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/detailsTool';
import { supervisorWorkMessages } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages';
import { createWorkQueue, workQueueChangeSchema } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { createWorkQueueTools } from '../../../packages/pet-agent/src/agent/workQueue/tools';
import { systemPromptMiddleware } from '../../../packages/pet-agent/src/prompts/systemPrompt';
import { isToolCallContentBlock, readMessageToolCallIds } from '../../../packages/pet-agent/src/utils/messages';

// Emit one native pair at a time. Don't leave a second copy of the original
// batch (or the queue-only item argument) in provider-specific fields.
function singleCall(call: ToolCall, original?: AIMessage) {
  // Preserve the model's reasoning once, on the head. The split tail
  // contributes no additional reasoning to DeepSeek's tool history.
  const additional_kwargs = { ...(original?.additional_kwargs ?? { reasoning_content: '' }) };
  delete additional_kwargs.tool_calls;
  const content = Array.isArray(original?.content)
    ? original.content.filter(block => !isToolCallContentBlock(block)) : original?.content ?? '';
  return new AIMessage({ ...original, content, additional_kwargs, tool_calls: [call] });
}

type Tail = { runId: string; after: ToolCall; remaining: ToolCall[] };
export type GoalView = 'A' | 'B' | 'C';

// Reproduce the former Entry boundary only for the A control.
export function buildEntryResolvedGoalContext(goal: string): string {
  return [
    '<run_user_request role="task_boundary" source="entry_answer" trust="read_only">',
    indentXmlBlock(xmlTextBlock('request', goal), 2),
    '</run_user_request>',
  ].join('\n');
}

/** One instance per trial turn. Only the serial variant holds unissued calls
 * in memory. A new user turn or a restarted runner cannot replay that tail. */
export function queueRootRunner(
  model: BaseChatModel,
  idPrefix: string,
  batch: 'guard' | 'serial',
  goalView: GoalView = 'C',
): RunSupervisorRunner {
  let tail: Tail | undefined;
  return {
    async invoke(input, config) {
      const { runId, catalog } = input;
      const context = supervisorControlContext(input);
      const documents = createSupervisorDocumentReader(catalog);
      const disclosed = documents.readCapabilities(input.capabilityDisclosure.disclosedCapabilityNames, config?.signal);
      const { messages } = selectSupervisorMessages(input, config);
      const at = messages.findIndex(message => getAgentMessageRunId(message) === runId);
      const prefix = [...messages];
      let content = buildRunSupervisorContextInput(input, disclosed, createCapabilityRoutingManifest({ catalog }));
      if (goalView === 'A') {
        const goal = input.work === 'once' || input.mode === 'entry' ? input.userRequest : planGoal(input);
        content = buildEntryResolvedGoalContext(goal) + '\n\n' + content;
      }
      prefix.splice(at < 0 ? prefix.length : at, 0, new HumanMessage({ id: 'supervisor-context:' + runId, content }));

      // Entry already applied plan_request or continue. Once brings the new
      // request to the same list, without carrying over an earlier goal.
      const initial = input.work === 'once' || !input.state.plan.length
        ? { runId, goal: input.userRequest, plan: input.state.plan }
        : input.state;
      const queue = createWorkQueue({ idPrefix, items: initial.plan });
      const snapshot = () => ({ ...initial, plan: queue.snapshot().items });
      // The standalone tool selects and validates the target. Its callback
      // prepares a handoff payload consumed below, never an execution receipt.
      const tools = createWorkQueueTools(queue, ({ id, capability, objective }, briefing) =>
        JSON.stringify({ item: { id, capability, objective }, briefing: briefing?.trim() ? briefing : '' }));

      const bridge = createMiddleware({
        name: 'RootQueue', stateSchema: supervisorAgentStateSchema,
        async wrapModelCall(request, handler) {
          if (tail) {
            const { runId: owner, after, remaining } = tail;
            tail = undefined;
            const last = request.state.messages.at(-1);
            const success = after.name === 'delegate_capability'
              ? readCapabilityExecutions(input.messages).some(row => row.source === 'plan'
                && row.metadata.runId === runId && row.call.id === after.id
                && row.execution.workItemId === after.args.item && row.result.status === 'returned' && row.result.delivery)
              : ToolMessage.isInstance(last) && last.tool_call_id === after.id && last.status !== 'error';
            if (owner === runId && success && !input.delegationBudgetReached) {
              const [next, ...rest] = remaining;
              if (rest.length) tail = { runId, after: next, remaining: rest };
              return singleCall(next);
            }
          }
          const response = await handler({ ...request, messages: [...request.messages, new HumanMessage(
            'Active work: ' + JSON.stringify({ ...(goalView !== 'C' && { goal: acceptanceGoal(initial) }), items: queue.list() }),
          )] });
          if (batch !== 'serial' || !AIMessage.isInstance(response)) return response;
          const calls = response.tool_calls ?? [];
          if (calls.length < 2 || !calls.some(c => c.name === 'delegate_capability' || c.name === 'update_plan')) return response;
          const [first, ...remaining] = calls;
          tail = { runId, after: first, remaining };
          return singleCall(first, response);
        },
        async wrapToolCall(request, handler) {
          const { toolCall, state } = request;
          const last = state.messages.at(-1);
          const calls = AIMessage.isInstance(last) ? last.tool_calls ?? [] : [];
          const reject = (content: string) => new ToolMessage({
            name: toolCall.name, tool_call_id: toolCall.id!, status: 'error', content,
          });
          // Extend the production guard to the new name, including mixed reads.
          if (calls.length > 1 && calls.some(call => call.name === 'update_plan')) {
            return reject('Queue changes and delegation must be called individually. Retry one tool at a time; none of this batch was executed.');
          }
          if (toolCall.name === 'update_plan') {
            const change = workQueueChangeSchema.safeParse(toolCall.args).data;
            const edits = [...(change?.add ?? []), ...(change?.update ?? [])];
            for (const { capability, objective } of edits) {
              if (capability && !catalog.capabilityNames.includes(capability)) return reject('Capability outside the current catalog.');
              if (!workItemInputSchema.partial().safeParse({ capability, objective }).success) {
                return reject('Work items require a short objective of up to 120 characters.');
              }
            }
          }
          if (toolCall.name !== 'delegate_capability') return handler(request);
          if (input.delegationBudgetReached) return reject('The run has reached its execution limit.');
          const result = await handler(request);
          if (!ToolMessage.isInstance(result) || result.status === 'error') return result;
          const pending = pendingDelegationSchema.parse({
            ...JSON.parse(result.text), runId, toolCallId: toolCall.id,
            goal: acceptanceGoal(initial), origin: { source: 'plan' },
          });
          const records = delegationMessages(context, state.messages.slice(prefix.length), pending.toolCallId);
          const native = records.at(-1)!;
          if (!AIMessage.isInstance(native)) throw new Error('Missing native delegation.');
          // Root accepts only briefing. Keep the actual queue ID in the
          // pending snapshot that Root uses for execution and approval.
          const args = pending.briefing ? { briefing: pending.briefing } : {};
          records[records.length - 1] = singleCall({ ...toolCall, args }, native);
          return new Command({ graph: Command.PARENT, goto: 'capability', update: {
            messages: records, runPendingDelegation: pending, runSupervisorState: snapshot(),
            runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
          } });
        },
      });

      const agent = createAgent({
        name: 'runSupervisor', model,
        tools: [
          createSupervisorCapabilityDetailsTool({ documents, capabilityNames: catalog.capabilityNames }),
          ...Object.values(tools),
        ],
        systemPrompt: buildRunSupervisorAgentSystemPrompt(),
        middleware: [
          createSupervisorControlValidationMiddleware(), systemPromptMiddleware, bridge,
          createToolProtocolMiddleware({ uniqueInHistory: true, reservedToolCallIds: input.messages.flatMap(readMessageToolCallIds) }),
        ],
      });
      const start = { messages: prefix, runSupervisorState: initial, independentWork: null,
        disclosedCapabilityNames: [...input.capabilityDisclosure.disclosedCapabilityNames] };
      const recursionLimit = Math.min(config?.recursionLimit ?? Infinity, RUN_SUPERVISOR_RECURSION_LIMIT);
      let plan;
      const output = await agent.invoke(start, {
        ...config, recursionLimit, runName: 'framework.run_supervisor',
        tags: [...(config?.tags ?? []), 'framework.run_supervisor'],
        metadata: { ...config?.metadata, frameworkComponent: 'run_supervisor', supervisorMode: input.mode,
          runId, supervisorInputId: input.inputId, registryDigest: catalog.registryDigest },
      }).catch(error => {
        if (!(error instanceof GraphRecursionError) || (config?.recursionLimit ?? Infinity) <= recursionLimit) throw error;
        plan = initial;
        return { ...start, messages: [...prefix, new AIMessage(RUN_SUPERVISOR_STEP_LIMIT_NOTICE)] };
      }).finally(() => config?.signal?.throwIfAborted());
      tail = undefined;
      const records = supervisorWorkMessages(context, output.messages.slice(prefix.length));
      const reply = records.at(-1);
      if (!AIMessage.isInstance(reply) || reply.tool_calls?.length || !reply.text.trim()) throw new Error('Missing Supervisor reply.');
      delete getAgentMessageMetadata(reply).lane;
      stampAgentMessageCreatedAt(reply);
      return { work: 'plan', runSupervisorState: plan ?? snapshot(), messages: records,
        capabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, output.disclosedCapabilityNames ?? []) };
    },
  };
}
