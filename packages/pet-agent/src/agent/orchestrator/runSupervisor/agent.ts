import { isDeepStrictEqual } from 'node:util';
import { createSupervisorControlValidationMiddleware } from './controlMiddleware';
import { createReviewCurrentTool } from './tools/reviewCurrentTool';
import { createDelegateCapabilityTool } from './tools/delegateCapabilityTool';
import { createSubmitWorkTool } from './tools/submitWorkTool';
import { createAdjustPlanTool } from './tools/adjustPlanTool';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { GraphRecursionError } from '@langchain/langgraph';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { RunnableConfig } from '@langchain/core/runnables';
import { createAgent, createMiddleware } from 'langchain';
import { createSupervisorDocumentReader } from './capabilityDocuments';
import { buildRunSupervisorAgentSystemPrompt, buildRunSupervisorContextInput } from '../prompts/runSupervisorAgent';
import type { RunSupervisorInput, RunSupervisorResult, RunSupervisorRunner } from './runner';
import { queryAgentMessages, getAgentMessageMetadata, getAgentMessageRunId, isEntryRoutingMessage, stampAgentMessageCreatedAt } from '../../messages';
import { readMessageToolCallIds } from '../../../utils/messages';
import { createToolProtocolMiddleware } from '../modelInvocation';
import { systemPromptMiddleware } from '../../../prompts/systemPrompt';
import { mergeCapabilityDisclosure } from './capabilityDisclosure';
import { createSupervisorCapabilityDetailsTool } from './tools/detailsTool';
import { createCapabilityRoutingManifest } from './routingManifest';
import { supervisorWorkMessages } from './workMessages';
import { hasEntryOnceHandoff } from '../entryRouting';
import { supervisorControlContext } from './input';
import { buildWorkProgress, hasPlanConfirmation, renderCurrentWorkItem, renderWorkProgress } from './workProgress';
import { currentSupervisorTask, supervisorAgentStateSchema } from './state';

/**
 * Graph steps, roughly 20 model turns. A healthy invocation uses 2-6 turns; this
 * only stops a runaway tool loop.
 */
export const RUN_SUPERVISOR_RECURSION_LIMIT = 40;

export const RUN_SUPERVISOR_STEP_LIMIT_NOTICE = '本轮规划的决策步数已达到上限，任务尚未完成，当前计划已保留。你可以继续当前任务。';

export function createRunSupervisorAgent(params: {
  model: BaseChatModel;
  defaultCapabilityName?: string;
  maxDocumentReadBytes?: number;
}): RunSupervisorRunner {
  return {
    async invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult> {
      const signal = runnableConfig?.signal;
      signal?.throwIfAborted();

      // Project Root history and read-only facts for this invocation.
      const context = supervisorControlContext(input);
      const documents = createSupervisorDocumentReader(input.catalog, params.maxDocumentReadBytes);
      const routing = createCapabilityRoutingManifest({
        catalog: input.catalog,
        defaultCapabilityName: params.defaultCapabilityName,
      });
      const disclosedDocuments = documents.readCapabilities(input.capabilityDisclosure.disclosedCapabilityNames, signal);
      const selected = queryAgentMessages(input.messages).main().supervisor(input.runId).select().messages;
      // Supervisor writes its calls back to Root, where Entry's IDs are still in use.
      const reservedToolCallIds = input.messages.filter(isEntryRoutingMessage).flatMap(readMessageToolCallIds);
      // Run-stable facts sit right before this run's messages: earlier history
      // and this context stay a cacheable prefix across the run's invocations.
      const runStart = selected.findIndex((message) => getAgentMessageRunId(message) === input.runId);
      const at = runStart < 0 ? selected.length : runStart;
      const runContext = new HumanMessage({
        id: `supervisor-context:${input.runId}`,
        content: buildRunSupervisorContextInput(input, disclosedDocuments, routing),
      });
      const initialPlan = input.work === 'plan' ? input.state : null;
      const progress = buildWorkProgress({
        plan: initialPlan, messages: selected, runId: input.runId,
      });
      const agentMessages = [...selected.slice(0, at), runContext, ...selected.slice(at)];
      const progressId = `supervisor-progress:${input.runId}:${input.inputId}`;
      if (progress) agentMessages.push(new HumanMessage({
        id: progressId,
        content: renderWorkProgress(progress),
      }));
      let firstModelRequest = true;
      const explicitOnce = input.work === 'once' && hasEntryOnceHandoff(input.messages, input.runId);
      const agent = createAgent({
        name: 'runSupervisor',
        model: params.model,
        tools: [
          createSupervisorCapabilityDetailsTool({ documents, capabilityNames: input.catalog.capabilityNames }),
          ...(explicitOnce
            ? input.mode === 'entry' ? [createSubmitWorkTool(context, true), createDelegateCapabilityTool(input, agentMessages.length)] : []
            : [createSubmitWorkTool(context), createReviewCurrentTool(context), createAdjustPlanTool(context),
              createDelegateCapabilityTool(input, agentMessages.length)]),
        ],
        systemPrompt: buildRunSupervisorAgentSystemPrompt(input.mode === 'boundary' && Boolean(progress?.current?.delivery)),
        middleware: [
          createSupervisorControlValidationMiddleware(),
          systemPromptMiddleware,
          createToolProtocolMiddleware({ uniqueInHistory: true, reservedToolCallIds }),
          ...(progress ? [createMiddleware({
            name: 'SupervisorWorkProgress',
            stateSchema: supervisorAgentStateSchema,
            wrapModelCall: (request, handler) => {
              if (firstModelRequest) {
                firstModelRequest = false;
                return handler(request);
              }
              // Later requests use fresh plan receipts or a compact current-item reminder.
              // Leave the graph input in place for native handoff and output slicing.
              const { runSupervisorState: plan, independentWork } = request.state;
              const messages = request.messages.filter(message => message.id !== progressId);
              const current = !independentWork && plan?.runId === input.runId && !hasPlanConfirmation(messages, plan)
                ? currentSupervisorTask(plan) : null;
              if (current) messages.push(new HumanMessage({ id: progressId, content: renderCurrentWorkItem(current) }));
              return handler({ ...request, messages });
            },
          })] : []),
        ],
      });
      // A stricter caller limit stays the caller's hard breaker; only this
      // invocation's own limit is a runtime stop with a notice.
      const callerRecursionLimit = runnableConfig?.recursionLimit;
      const ownsRecursionLimit = callerRecursionLimit === undefined || RUN_SUPERVISOR_RECURSION_LIMIT < callerRecursionLimit;
      let result;
      try {
        result = await agent.invoke({
          messages: agentMessages,
          independentWork: null,
          runSupervisorState: initialPlan,
          disclosedCapabilityNames: [...input.capabilityDisclosure.disclosedCapabilityNames],
        }, {
          ...runnableConfig,
          recursionLimit: ownsRecursionLimit ? RUN_SUPERVISOR_RECURSION_LIMIT : callerRecursionLimit,
          runName: 'framework.run_supervisor',
          tags: [...(runnableConfig?.tags ?? []), 'framework.run_supervisor'],
          metadata: {
            ...runnableConfig?.metadata,
            frameworkComponent: 'run_supervisor',
            runId: input.runId,
            supervisorInputId: input.inputId,
            registryDigest: input.catalog.registryDigest,
            supervisorMode: input.mode,
          },
        }).finally(() => {
          // Preserve cancellation even when LangChain wraps a tool failure in a
          // middleware error.
          signal?.throwIfAborted();
        });
      } catch (error) {
        if (!(error instanceof GraphRecursionError) || !ownsRecursionLimit) throw error;
        // A runtime stop, like the Root iteration limit: keep the facts this
        // invocation started from and hand the user a deterministic notice.
        result = {
          runSupervisorState: initialPlan,
          independentWork: null,
          disclosedCapabilityNames: [],
          messages: [...agentMessages, new AIMessage({
            id: `supervisor-step-limit:${input.runId}:${input.inputId}`,
            content: RUN_SUPERVISOR_STEP_LIMIT_NOTICE,
          })],
        };
      }

      // createAgent returns its input too. Persist only this invocation's new work;
      // never persist temporary context or retag canonical main messages.
      const work = result.messages.slice(agentMessages.length);
      const capabilityDisclosure = mergeCapabilityDisclosure(input.capabilityDisclosure, result.disclosedCapabilityNames ?? []);
      const records = supervisorWorkMessages(context, work);
      const last = records.at(-1);
      if (AIMessage.isInstance(last) && !last.tool_calls?.length && last.text.trim()) {
        // Publish the final message itself; private tool-loop work stays in its lane.
        delete getAgentMessageMetadata(last).lane;
        stampAgentMessageCreatedAt(last);
        const reply = { capabilityDisclosure, messages: records };
        const plan = result.runSupervisorState;
        // An independent clarification can leave a previously saved plan untouched.
        if (plan && (!result.independentWork || !isDeepStrictEqual(plan, initialPlan))) {
          return { ...reply, work: 'plan', runSupervisorState: plan };
        }
        return { ...reply, work: 'once' };
      }
      throw new Error('Supervisor must reply or explicitly request execution.');
    },
  };
}
