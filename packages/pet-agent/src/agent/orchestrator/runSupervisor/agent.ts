import { createSupervisorControlValidationMiddleware } from './controlMiddleware';
import { createSupervisorWorkTools } from './tools/delegateCapabilityTool';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { GraphRecursionError } from '@langchain/langgraph';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { RunnableConfig } from '@langchain/core/runnables';
import { createAgent, createMiddleware } from 'langchain';
import { createSupervisorDocumentReader } from './capabilityDocuments';
import { buildRunSupervisorAgentSystemPrompt, buildRunSupervisorContextInput } from '../prompts/runSupervisorAgent';
import type { RunSupervisorInput, RunSupervisorResult, RunSupervisorRunner } from './runner';
import { getAgentMessageMetadata, getAgentMessageRunId, stampAgentMessageCreatedAt } from '../../messages';
import { readMessageToolCallIds } from '../../../utils/messages';
import { createToolProtocolMiddleware } from '../modelInvocation';
import { systemPromptMiddleware } from '../../../prompts/systemPrompt';
import { mergeCapabilityDisclosure, type CapabilityDisclosureState } from './capabilityDisclosure';
import { createSupervisorCapabilityDetailsTool } from './tools/detailsTool';
import { createCapabilityRoutingManifest } from './routingManifest';
import { fitQueryResults, supervisorWorkMessages } from './workMessages';
import { selectSupervisorMessages } from '../messageViews';
import { createWorkQueue } from '../../workQueue/queue';
import { createSupervisorQueue, supervisorAgentStateSchema, supervisorSnapshot } from './state';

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
  inputBudgetTokens?: number;
}): RunSupervisorRunner {
  return {
    async invoke(input: RunSupervisorInput, runnableConfig?: RunnableConfig): Promise<RunSupervisorResult> {
      const signal = runnableConfig?.signal;
      signal?.throwIfAborted();

      // Project Root history and read-only facts for this invocation.
      const documents = createSupervisorDocumentReader(input.catalog, params.maxDocumentReadBytes);
      const routing = createCapabilityRoutingManifest({
        catalog: input.catalog,
        defaultCapabilityName: params.defaultCapabilityName,
      });
      const initialNames = input.capabilityDisclosure.disclosedCapabilityNames;
      const disclosedDocuments = documents.readCapabilities(initialNames, signal);
      // A resumed decision can start at the model, at tools, or with a saved reply.
      // Its messages and disclosures belong to the original catalog.
      let budgetRestored = false;
      function checkDisclosure(state: CapabilityDisclosureState) {
        if (state.registryDigest !== input.catalog.registryDigest) {
          throw new Error('Supervisor capability catalog changed. Start a new request to use the current catalog.');
        }
        if (!budgetRestored) {
          documents.readCapabilities(state.disclosedCapabilityNames.filter(name => !initialNames.includes(name)), signal);
          budgetRestored = true;
        }
      }
      const { messages: selected } = selectSupervisorMessages(input, runnableConfig);
      // Calls land in Root. Even IDs hidden by this phase's view remain in use.
      const reservedToolCallIds = input.messages.flatMap(readMessageToolCallIds);
      // Run-stable facts sit right before this run's messages: earlier history
      // and this context stay a cacheable prefix across the run's invocations.
      const runStart = selected.findIndex((message) => getAgentMessageRunId(message) === input.runId);
      const at = runStart < 0 ? selected.length : runStart;
      const runContext = new HumanMessage({
        id: `supervisor-context:${input.runId}`,
        content: buildRunSupervisorContextInput(input, disclosedDocuments, routing),
      });
      const agentMessages = [...selected.slice(0, at), runContext, ...selected.slice(at)];
      const workTools = createSupervisorWorkTools(input, agentMessages.length);
      const agent = createAgent({
        name: 'runSupervisor',
        model: params.model,
        tools: [
          createSupervisorCapabilityDetailsTool({ documents, capabilityNames: input.catalog.capabilityNames }),
          ...Object.values(workTools),
        ],
        systemPrompt: buildRunSupervisorAgentSystemPrompt(),
        middleware: [
          createSupervisorControlValidationMiddleware(input, agentMessages.length, checkDisclosure),
          systemPromptMiddleware,
          createToolProtocolMiddleware(reservedToolCallIds),
          createMiddleware({
            name: 'SupervisorWorkProgress',
            stateSchema: supervisorAgentStateSchema,
            // A fresh view on every call, never written to the main conversation.
            wrapModelCall: (request, handler) => {
              const messages = [...request.messages, new HumanMessage({
                id: `supervisor-progress:${input.inputId}`,
                content: 'Work items: ' + JSON.stringify({ items: createWorkQueue(request.state.workQueue).list() }),
              })];
              if (workTools.queryAgentMessages && params.inputBudgetTokens) {
                fitQueryResults(messages, request, params.inputBudgetTokens);
              }
              return handler({ ...request, messages });
            },
          }),
        ],
      });
      // A stricter caller limit stays the caller's hard breaker; only this
      // invocation's own limit is a runtime stop with a notice.
      const callerRecursionLimit = runnableConfig?.recursionLimit;
      const ownsRecursionLimit = callerRecursionLimit === undefined || RUN_SUPERVISOR_RECURSION_LIMIT < callerRecursionLimit;
      let result = {
        messages: agentMessages,
        workQueue: createSupervisorQueue(input.state, input.runId).snapshot(),
        registryDigest: input.catalog.registryDigest,
        disclosedCapabilityNames: [...initialNames],
      };
      try {
        const options = {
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
        };
        // Keep the last applied state even if the next step exceeds our limit.
        const stream = await agent.stream(result, { ...options, streamMode: 'values', subgraphs: false });
        for await (const state of stream) result = state;
      } catch (error) {
        if (!(error instanceof GraphRecursionError) || !ownsRecursionLimit) throw error;
        // Retain successful queue edits even when this tool loop exhausts its budget.
        result = {
          ...result,
          disclosedCapabilityNames: [],
          messages: [...agentMessages, new AIMessage({
            id: `supervisor-step-limit:${input.runId}:${input.inputId}`,
            content: RUN_SUPERVISOR_STEP_LIMIT_NOTICE,
          })],
        };
      } finally {
        // LangChain can wrap cancellation in a middleware error.
        signal?.throwIfAborted();
      }

      // createAgent returns its input too. Persist only this invocation's new work;
      // never persist temporary context or retag canonical main messages.
      checkDisclosure(result);
      const work = result.messages.slice(agentMessages.length);
      const capabilityDisclosure = mergeCapabilityDisclosure(input.capabilityDisclosure, result.disclosedCapabilityNames ?? []);
      const records = supervisorWorkMessages(input.runId, work);
      const last = records.at(-1);
      if (AIMessage.isInstance(last) && !last.tool_calls?.length && last.text.trim()) {
        // Publish the final message itself; private tool-loop work stays in its lane.
        delete getAgentMessageMetadata(last).lane;
        stampAgentMessageCreatedAt(last);
        return { capabilityDisclosure, messages: records, runSupervisorState: supervisorSnapshot(input.runId, result.workQueue) };
      }
      throw new Error('Supervisor must reply or explicitly request execution.');
    },
  };
}
