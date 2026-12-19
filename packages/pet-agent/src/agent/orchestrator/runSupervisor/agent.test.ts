import { planWorkForFixture, supervisorReply } from './testing';
import { createDeliveryResult, readFixtureDelivery } from '../../../testing/capabilityDelivery';

import assert from 'node:assert/strict';
import { createCapabilityExecutionMessage, readCapabilityExecutionCall } from '../executionMessages';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { StructuredTool } from '@langchain/core/tools';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import {
  Annotation,
  END,
  MemorySaver,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { z } from 'zod';
import {
  RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
} from './tools/detailsTool';
import type { CapabilityCatalog } from './capabilityCatalog';
import { createRunSupervisorProbe as createRunSupervisorAgent } from './testing';
import { createRunSupervisorAgent as createProductionSupervisor, RUN_SUPERVISOR_RECURSION_LIMIT, RUN_SUPERVISOR_STEP_LIMIT_NOTICE } from './agent';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../controlPrimitives';
import type { RunSupervisorInput } from './runner';
import { createCapabilityDisclosureState } from './capabilityDisclosure';
import { parseSupervisorControl } from './testing';
import { workItemId } from './controlContext';
import { MAX_OBJECTIVE_CHARS } from './protocol';
type SupervisorDelegationInput = { delegationId: string; runId: string; capability: string; task: string };
type CapabilityPlanTask = { capability: string; objective: string };
import {
  setAgentMessageDelegationScope,
  setAgentMessageMetadata,
} from '../../messages';

function commandOnly(value: unknown) {
  const result = value as { reply?: string; messages: BaseMessage[] };
  const request = result.messages.filter((message) => AIMessage.isInstance(message)
    && message.tool_calls?.some((call) => ['submit_work', 'adjust_plan', 'review_current'].includes(call.name))).at(-1) as AIMessage;
  const call = request?.tool_calls?.[0];
  if (!call) return { reply: supervisorReply(result) };
  const parsed = parseSupervisorControl({ name: call.name, args: call.args });
  return parsed.name === 'review_current' && supervisorReply(result) !== undefined
    ? { ...parsed, args: { ...parsed.args, reply: supervisorReply(result) } } : parsed;
}

// Actual call derivation, exclusivity and duplicate settlement are tested in
// workMessages.test.ts and the production graph's handoff.test.ts.
type ScriptedToolCall = {
  id?: string;
  name: string;
  args: Record<string, unknown>;
};

type ScriptedStructuredOutput = {
  kind: 'plan' | 'advance' | 'unavailable';
  args: Record<string, unknown>;
};

function collectJsonSchemaReferences(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(collectJsonSchemaReferences);
  }
  if (!value || typeof value !== 'object') {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) => {
    if (key === '$ref' && typeof child === 'string') {
      return [child];
    }
    return collectJsonSchemaReferences(child);
  });
}

function assertSupervisorTools(bindings: readonly string[][]) {
  const tools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work'];
  assert.ok(bindings.length > 0);
  for (const names of bindings) assert.deepEqual([...names].sort(), tools);
}

function readMessageText(message: BaseMessage): string {
  return message.text;
}

class ScriptedSupervisorModel extends BaseChatModel {
  readonly invocations: BaseMessage[][] = [];
  readonly boundToolNames: string[] = [];
  readonly boundToolNameHistory: string[][] = [];
  readonly boundToolOptions: Array<Record<string, unknown> | undefined> = [];
  readonly structuredOutputToolNames = new Map<string, string>();
  readonly structuredOutputSchemaReferences: string[] = [];
  readonly structuredOutputPlanLimits: number[] = [];
  readonly structuredOutputCapabilityEnums: string[][] = [];
  #responseIndex = 0;
  #followUp: ((messages: BaseMessage[]) => AIMessage) | undefined;

  constructor(
    private readonly responses: ReadonlyArray<{
      content?: string;
      toolCalls?: readonly ScriptedToolCall[];
      structuredOutput?: ScriptedStructuredOutput;
      nextTask?: CapabilityPlanTask | null; // null leaves the next model turn to the script.
    }>,
  ) {
    super({});
  }

  _llmType() {
    return 'scripted-capability-supervisor';
  }

  bindTools(tools: StructuredTool[], options?: Record<string, unknown>) {
    const toolEntries = tools as unknown as Array<{
      name?: string;
      schema?: StructuredTool['schema'];
      function?: {
        name?: string;
        parameters?: Record<string, unknown>;
      };
    }>;
    const boundNames = toolEntries.flatMap((entry) => {
      const name = entry.name ?? entry.function?.name;
      return name ? [name] : [];
    });
    this.boundToolOptions.push(options);
    this.boundToolNames.splice(
      0,
      this.boundToolNames.length,
      ...toolEntries.flatMap((entry) => {
        const name = entry.name ?? entry.function?.name;
        return name ? [name] : [];
      }),
    );
    this.boundToolNameHistory.push([...this.boundToolNames]);
    this.structuredOutputToolNames.clear();
    this.structuredOutputSchemaReferences.splice(
      0,
      this.structuredOutputSchemaReferences.length,
    );
    this.structuredOutputPlanLimits.splice(
      0,
      this.structuredOutputPlanLimits.length,
    );
    this.structuredOutputCapabilityEnums.splice(
      0,
      this.structuredOutputCapabilityEnums.length,
    );
    for (const entry of toolEntries) {
      const name = entry.name ?? entry.function?.name;
      const kind = name === 'submit_work'
        ? 'plan'
        : name === 'review_current' ? 'advance'
        : name === 'report_unavailable' ? 'unavailable' : null;
      if (name && kind) {
        const parameters = entry.function?.parameters ?? (entry.schema && toJsonSchema(entry.schema));
        this.structuredOutputToolNames.set(kind, name);
        this.structuredOutputSchemaReferences.push(
          ...collectJsonSchemaReferences(parameters),
        );
        const tasks = (parameters as {
          properties?: {
            tasks?: { maxItems?: number; items?: { properties?: { capability?: { enum?: unknown[] } } } };
          };
        } | undefined)?.properties?.tasks;
        if (kind === 'plan' && typeof tasks?.maxItems === 'number') {
          this.structuredOutputPlanLimits.push(tasks.maxItems);
        }
        const capabilityEnum = tasks?.items?.properties?.capability?.enum;
        if (kind === 'plan' && Array.isArray(capabilityEnum)) {
          this.structuredOutputCapabilityEnums.push(
            capabilityEnum.filter((name): name is string => typeof name === 'string'),
          );
        }
      }
    }
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    if (this.#followUp) {
      const message = this.#followUp(messages);
      this.#followUp = undefined;
      return { generations: [{ message, text: message.text }] };
    }
    this.invocations.push([...messages]);
    const response = this.responses[this.#responseIndex] ?? { content: 'done' };
    this.#responseIndex += 1;
    const structuredToolCall = response.structuredOutput
      ? [{
          id: `structured-${String(this.#responseIndex)}`,
          name: this.structuredOutputToolNames.get(
            response.structuredOutput.kind,
          ) ?? `missing-${response.structuredOutput.kind}-output-tool`,
          args: response.structuredOutput.kind === 'unavailable'
            ? {}
            : response.structuredOutput.kind === 'advance'
              ? { completed: true, reason: 'Current task delivery is evidenced.' } : response.structuredOutput.args,
        }]
      : undefined;
    // Expand legacy scenario notation into explicit model decisions, not runtime behavior.
    const calls = (response.toolCalls ?? structuredToolCall)?.map((call) => ({ ...call, args: { ...call.args } }));
    const control = calls?.length === 1 ? calls[0] : undefined;
    if (control && ['submit_work', 'adjust_plan', 'review_current'].includes(control.name)) {
      const reply = control.args.reply;
      delete control.args.reply;
      if (reply) {
        this.#followUp = () => new AIMessage(String(reply));
      } else if (response.nextTask !== null) {
        const item = response.nextTask ?? (Array.isArray(control.args.tasks) ? control.args.tasks[0] : undefined);
        if (item) this.#followUp = messages => new AIMessage({ content: '', tool_calls: [{
          id: `${control.id}:execute`, name: 'delegate_capability', type: 'tool_call',
          args: planWorkForFixture(messages, item, 'Execute the current objective.'),
        }] });
      }
    }
    const message = new AIMessage({
      content: response.content ?? '',
      tool_calls: calls?.map((call) => ({
        ...call,
        type: 'tool_call' as const,
      })),
    });
    return { generations: [{ message, text: String(message.content) }] };
  }
}

class AbortableSupervisorModel extends BaseChatModel {
  onStarted: () => void = () => {};

  _llmType() {
    return 'abortable-capability-supervisor';
  }

  bindTools() {
    return this;
  }

  async _generate(
    _messages: BaseMessage[],
    options: this['ParsedCallOptions'],
  ) {
    await new Promise<void>((_resolve, reject) => {
      options.signal?.throwIfAborted();
      options.signal?.addEventListener('abort', () => {
        reject(options.signal?.reason ?? new Error('aborted'));
      }, { once: true });
      this.onStarted();
    });
    const message = new AIMessage('late');
    return { generations: [{ message, text: 'late' }] };
  }
}

function sha256(content: string) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function createTestCatalog(
  documents: Record<string, string>,
): CapabilityCatalog {
  const entries = Object.entries(documents).sort(([a], [b]) => a.localeCompare(b)).map(([capabilityName, content]) => ({
    capabilityName,
    content,
    description: content.match(/^description:\s*(.+)$/m)?.[1]?.trim()
      .replace(/^['"]|['"]$/g, '') ?? `${capabilityName} capability`,
    toolkits: [],
  }));
  return {
    registryDigest: sha256(JSON.stringify(entries)),
    capabilityNames: entries.map(({ capabilityName }) => capabilityName),
    entries,
  };
}

function capabilityDocument(params: {
  name: string;
  description: string;
  instructions: string;
}) {
  return [
    '---',
    `name: ${params.name}`,
    `description: ${params.description}`,
    'uses: []',
    'version: 1',
    '---',
    '',
    params.instructions,
    '',
  ].join('\n');
}

function supervisorInput(
  catalog: CapabilityCatalog,
  overrides: Partial<RunSupervisorInput> & {
    currentTask?: SupervisorDelegationInput | null;
    remainingPlan?: CapabilityPlanTask[];
  } = {},
): RunSupervisorInput {
  const input: RunSupervisorInput = {
    work: 'plan', mode: 'entry', inputId: 'trace_started:trace-test', runId: 'run-test',
    userRequest: 'Research the repository and then prepare a review.', messages: [],
    state: { runId: null, goal: null, plan: [] }, catalog,
    capabilityDisclosure: createCapabilityDisclosureState({ catalog }), ...overrides,
  };
  const current = overrides.currentTask;
  const plan = [...(current ? [{ id: current.delegationId, capability: current.capability,
    objective: current.task, status: 'pending' as const }] : []),
    ...(overrides.remainingPlan ?? []).map((task, i) => ({ ...task, id: `future:${i}`, status: 'pending' as const }))];
  // Historical scenario fixtures supply reports; represent their evidence as
  // the new actual call/result pair before invoking the production adapter.
  const reports = input.messages.flatMap((message) => {
    const report = readFixtureDelivery(message);
    return report && current && report.delegationId === current.delegationId ? [report] : [];
  });
  const messages = [...input.messages.filter((message) => !readFixtureDelivery(message))];
  for (const [i, report] of reports.entries()) {
    const callId = `fixture:${report.delegationId}:${i}`;
    const metadata = { runId: report.runId };
    messages.push(setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id: callId, name: 'delegate_capability', type: 'tool_call',
      args: { briefing: 'Execute the confirmed task.' },
    }] }), { ...metadata, source: 'supervisor' }));
    messages.push(createCapabilityExecutionMessage({ callId, metadata, goal: input.userRequest,
      execution: { workItemId: current!.delegationId, delegationId: current!.delegationId,
        capability: current!.capability, task: current!.task, briefing: 'Execute the confirmed task.' },
      result: { status: 'returned', delivery: { id: `delivery:${callId}`, task: current!.task, text: report.result, scope: {
        runId: report.runId, delegationId: report.delegationId, lane: report.sourceLane,
      } } },
    }));
  }
  const boundaryNames = plan.map((task) => task.capability).filter((name) => catalog.capabilityNames.includes(name));
  return { ...input, messages,
    state: overrides.state ?? { runId: input.mode === 'boundary' && plan.length ? input.runId : null,
      goal: input.userRequest, plan },
    capabilityDisclosure: overrides.capabilityDisclosure ?? { ...input.capabilityDisclosure,
      disclosedCapabilityNames: [...new Set([...input.capabilityDisclosure.disclosedCapabilityNames, ...boundaryNames])] },
  };
}

function submitArgs(
  capabilityName: string,
) {
  return {
    source: 'plan',
    tasks: [{
      capability: capabilityName,
      objective: 'Research the repository.',
    }, {
      capability: 'general',
      objective: 'Prepare the review from the findings.',
    }],
  };
}

test('completed graph checkpoints retain the decision without replaying the Supervisor invocation', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const changedCatalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle updated workspace tasks.',
      instructions: 'Use the updated Capability contract.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{ capability: 'general', objective: 'Complete trace A.' }],
      },
    },
  }, {
    toolCalls: [{
      id: 'done-a',
      name: 'review_current',
      args: { completed: true, reason: 'Current task delivery is evidenced.', reply: '已完成。' },
    }],
  }, { content: '当前没有可用的 Capability。' }, { content: '当前没有可用的 Capability。' }]);
  const supervisor = createRunSupervisorAgent({ model });
  const HarnessState = Annotation.Root({
    input: Annotation<RunSupervisorInput>({
      reducer: (_previous, next) => next,
    }),
    command: Annotation<unknown>({
      reducer: (_previous, next) => next,
      default: () => null,
    }),
  });
  const checkpointer = new MemorySaver();
  const graph = new StateGraph(HarnessState)
    .addNode('supervisor', async (state, config) => ({
      command: await supervisor.invoke(state.input, config),
    }))
    .addEdge(START, 'supervisor')
    .addEdge('supervisor', END)
    .compile({ checkpointer });
  const config = { configurable: { thread_id: 'supervisor-lane-root' } };
  const entryA = supervisorInput(catalog, {
    inputId: 'trace_started:trace-a',
    runId: 'run-a1',
    userRequest: 'PRIVATE_TRACE_A_GOAL',
    messages: [
      new HumanMessage('PRIOR_MAIN_CONVERSATION'),
      new HumanMessage('PRIVATE_TRACE_A_GOAL'),
    ],
  });
  const boundaryA = supervisorInput(catalog, {
    mode: 'boundary',
    inputId: 'announce:delegation-a:1',
    runId: 'run-a2',
    userRequest: entryA.userRequest,
    currentTask: {
      delegationId: 'delegation-a',
      runId: 'run-a',
      capability: 'general',
      task: 'Complete trace A.',
    },

    messages: [...[], ...[{
      messageId: 'announce-a',
      result: 'Trace A execution is complete.',
    }].map((attempt) => createDeliveryResult({
      id: 'announce:' + attempt.messageId, sourceLane: 'capability:general' as const, delegationId: 'delegation-a', runId: 'run-a', task: 'Complete trace A.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
    }))],
  });

  const entryState = await graph.invoke({ input: entryA }, config);
  assert.deepEqual(commandOnly(entryState.command), { name: 'submit_work', args: { source: 'plan', tasks: [{ capability: 'general', objective: 'Complete trace A.' }] } });
  assert.match(model.invocations[0]?.map(readMessageText).join('\n') ?? '', /PRIOR_MAIN_CONVERSATION/);
  const boundaryInput = {
    ...boundaryA,
    messages: [...entryA.messages, ...boundaryA.messages],
  };
  const boundaryState = await graph.invoke({ input: boundaryInput }, config);
  assert.deepEqual(commandOnly(boundaryState.command), {
    name: 'review_current', args: {
      completed: true,
      reason: 'Current task delivery is evidenced.',
      reply: '已完成。'
    }
  });
  assert.equal(model.invocations.length, 2);
  for (const messages of model.invocations) {
    const visible = messages.filter(message => message.text.includes(entryA.userRequest));
    assert.deepEqual(visible.map(readMessageText), [entryA.userRequest]);
    assert.ok(HumanMessage.isInstance(visible[0]));
  }
  assert.match(
    model.invocations[1]?.map(readMessageText).join('\n') ?? '',
    /Trace A execution is complete/,
  );
  const completedBoundaryInput = boundaryInput;

  const duplicateState = await graph.invoke(null, config);
  assert.deepEqual(commandOnly(duplicateState.command), {
    name: 'review_current', args: {
      completed: true,
      reason: 'Current task delivery is evidenced.',
      reply: '已完成。'
    }
  });
  assert.equal(model.invocations.length, 2, 'a completed checkpoint has no pending Supervisor node');

  const restartedModel = new ScriptedSupervisorModel([{ content: '当前没有可用的 Capability。' }]);
  const restartedSupervisor = createRunSupervisorAgent({ model: restartedModel });
  const restartedGraph = new StateGraph(HarnessState)
    .addNode('supervisor', async (state, runnableConfig) => ({
      command: await restartedSupervisor.invoke(state.input, runnableConfig),
    }))
    .addEdge(START, 'supervisor')
    .addEdge('supervisor', END)
    .compile({ checkpointer });
  const restartedState = await restartedGraph.invoke(null, config);
  assert.deepEqual(commandOnly(restartedState.command), {
    name: 'review_current', args: {
      completed: true,
      reason: 'Current task delivery is evidenced.',
      reply: '已完成。'
    }
  });
  assert.equal(restartedModel.invocations.length, 0, 'a rebuilt Supervisor must replay the persisted command');

  const changedRegistryState = await graph.invoke({
    input: { ...completedBoundaryInput, catalog: changedCatalog },
  }, config);
  assert.deepEqual(commandOnly(changedRegistryState.command), {
    reply: '当前没有可用的 Capability。',
  });
  assert.equal(model.invocations.length, 3, 'a new invocation revalidates registry documents');

  const requestB = new HumanMessage(randomUUID());
  const entryB = supervisorInput(catalog, {
    inputId: 'trace_started:trace-b',
    runId: 'run-b1',
    userRequest: randomUUID(),
    messages: [requestB],
  });
  const traceBState = await graph.invoke({ input: entryB }, config);
  assert.deepEqual(commandOnly(traceBState.command), {
    reply: '当前没有可用的 Capability。',
  });
  assert.equal(model.invocations.length, 4);
  const traceBMessages = model.invocations[3]?.map(readMessageText).join('\n') ?? '';
  assert.ok(traceBMessages.includes(requestB.text));
  assert.ok(!traceBMessages.includes(entryB.userRequest));
  assert.ok(!traceBMessages.includes(entryA.userRequest));
  assert.equal('messageUpdates' in (traceBState.command as object), false);

});

test('Supervisor Agent explores Capability documents and returns a compact ordered task plan', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories and gather evidence.',
      instructions: 'Research files and return a verified evidence summary.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete a general task.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      toolCalls: [{
        id: 'grep',
        name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
        args: { names: ['explore'] },
      }],
    },
    {
      structuredOutput: {
        kind: 'plan',
        args: submitArgs('explore'),
      },
    },
  ]);
  const request = new HumanMessage(randomUUID());
  const input = supervisorInput(catalog, { messages: [request], userRequest: randomUUID() });
  const result = await createRunSupervisorAgent({ model }).invoke(input);

  assertSupervisorTools(model.boundToolNameHistory);
  assert.equal(model.structuredOutputToolNames.size, 2);
  assert.ok(model.structuredOutputToolNames.has('plan'));
  assert.equal(model.structuredOutputToolNames.has('advance'), true);
  assert.equal(model.boundToolNames.includes('report_unavailable'), false);
  assert.deepEqual(model.structuredOutputSchemaReferences, []);
  assert.deepEqual(model.structuredOutputPlanLimits, [24]);
  assert.deepEqual(model.structuredOutputCapabilityEnums, []);
  assert.equal(model.boundToolOptions[0]?.tool_choice, undefined);
  assert.equal(model.boundToolOptions[1]?.tool_choice, undefined);
  assert.equal(model.invocations.length, 2);
  for (const messages of model.invocations) {
    assert.ok(messages.some(message => HumanMessage.isInstance(message) && message.text === request.text));
    assert.ok(!messages.some(message => message.text.includes(input.userRequest)));
  }
  assert.equal(result.runPendingDelegation?.goal, input.userRequest);
  const detailsResult = model.invocations[1]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.name === RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME);
  assert.ok(ToolMessage.isInstance(detailsResult));
  const detailsPayload = JSON.parse(String(detailsResult.content));
  assert.deepEqual(
    detailsPayload.documents.map((doc: { capabilityName: string }) => doc.capabilityName),
    ['explore'],
  );
  assert.deepEqual(
    [...detailsPayload.alreadyDisclosed, ...detailsPayload.documents.map((doc: { capabilityName: string }) => doc.capabilityName)],
    ['explore'],
  );
  assert.deepEqual(commandOnly(result), {
    name: 'submit_work', args: {
      source: 'plan',
      tasks: [{
        capability: 'explore',
        objective: 'Research the repository.',
      }, {
        capability: 'general',
        objective: 'Prepare the review from the findings.',
      }]
    }
  });
  assert.deepEqual(result.capabilityDisclosure?.disclosedCapabilityNames, [
    'explore',
  ]);
});

test('entry mode forms one executable task after Capability exploration', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect files and report evidence.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      toolCalls: [{
        id: 'grep',
        name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
        args: { names: ['investigate', 'repository'] },
      }],
    },
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'explore',
            objective: 'Inspect issue #473 and report the Supervisor Agent constraints.',
          }],
        },
      },
    },
  ]);

  const result = await createRunSupervisorAgent({ model })
    .invoke(supervisorInput(catalog));

  assert.equal(model.invocations.length, 2);
  assert.equal(model.structuredOutputToolNames.size, 2);
  assert.ok(model.structuredOutputToolNames.has('plan'));
  assert.equal(model.structuredOutputToolNames.has('advance'), true);
  assert.equal(model.boundToolNames.includes('report_unavailable'), false);
  const decision = commandOnly(result);
  assert.ok('name' in decision && decision.name === 'submit_work' && decision.args.source === 'plan');
  assert.equal(
    decision.args.tasks[0]?.objective,
    'Inspect issue #473 and report the Supervisor Agent constraints.',
  );
  assert.equal(decision.args.tasks.length, 1);
});

test('an oversized objective returns feedback and a concise plan can be committed', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'general',
            objective: 'x'.repeat(MAX_OBJECTIVE_CHARS + 1),
          }],
        },
      },
      nextTask: null,
    },
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'general',
            objective: 'Review the repository.',
          }],
        },
      },
    },
  ]);

  const result = await createRunSupervisorAgent({ model })
    .invoke(supervisorInput(catalog));
  assert.ok(result.messages.some(m => ToolMessage.isInstance(m) && m.status === 'error'));
  assert.equal(result.work, 'plan');
  assert.equal(result.runSupervisorState.plan[0].objective, 'Review the repository.');
  assert.equal(model.invocations.length, 2);
});

test('Supervisor accepts consecutive tasks from one Capability when the model keeps distinct boundaries', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'general',
            objective: 'Inspect the failing release and identify the exact package boundary.',
          }, {
            capability: 'general',
            objective: 'Apply the accepted findings, verify the package, and publish it.',
          }],
        },
      },
    },
  ]);

  const result = await createRunSupervisorAgent({ model })
    .invoke(supervisorInput(catalog));

  const decision = commandOnly(result);
  assert.ok('name' in decision && decision.name === 'submit_work' && decision.args.source === 'plan');
  assert.deepEqual(decision.args.tasks, [{
    capability: 'general',
    objective: 'Inspect the failing release and identify the exact package boundary.',
  }, {
    capability: 'general',
    objective: 'Apply the accepted findings, verify the package, and publish it.',
  }]);
});

test('Supervisor receives General routing metadata without preloading its document', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: '处理不需要更具体 Capability 的通用任务。',
      instructions: '使用通用工具读取和修改工作区。',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{
          capability: 'general',
          objective: 'Inspect and organize the requested Downloads directory.',
        }],
      },
    },
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      userRequest: '查看并整理 /Users/mac/Downloads 目录。\n\n用户明确允许使用通用工具。',
    }),
  );

  assert.deepEqual(commandOnly(result), {
    name: 'submit_work', args: {
      source: 'plan',
      tasks: [{
        capability: 'general',
        objective: 'Inspect and organize the requested Downloads directory.',
      }]
    }
  });
  // Dynamic Capability documents are projected into the invocation Human
  // message; the stable system prompt contains no catalog content.
  const systemMessage = model.invocations[0]?.[0];
  assert.ok(systemMessage);
  assert.equal(systemMessage._getType(), 'system');
  assert.doesNotMatch(readMessageText(systemMessage), /<capability_context/);
  assert.doesNotMatch(readMessageText(systemMessage), /通用工具读取和修改工作区/);
  const supervisorInputMessage = model.invocations[0]?.find(
    (message) => message instanceof HumanMessage,
  );
  assert.ok(supervisorInputMessage instanceof HumanMessage);
  assert.match(readMessageText(supervisorInputMessage), /<capability name="general">/);
  assert.match(readMessageText(supervisorInputMessage), /处理不需要更具体 Capability 的通用任务/);
  assert.doesNotMatch(readMessageText(supervisorInputMessage), /通用工具读取和修改工作区/);
  assert.equal(model.invocations.flat().some(
    (message) => message instanceof ToolMessage
      && message.name === RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
  ), false);
});

test('boundary projects the current lane announce into the standard model-visible shape', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect repository evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const currentAnnounce = new AIMessage({
    id: 'announce-current',
    content: 'The repository inspection is incomplete; dependency evidence is missing.',
  });
  setAgentMessageDelegationScope(currentAnnounce, {
    lane: 'capability:explore',
    runId: 'run-current',
    delegationId: 'delegation-current',
  });
  const privateLaneMessage = new AIMessage('PRIVATE_RAW_EXECUTOR_TRANSCRIPT');
  setAgentMessageMetadata(privateLaneMessage, {
    lane: 'capability:explore',
    runId: 'run-current',
    delegationId: 'delegation-current',
  });
  const priorMainRequest = new HumanMessage({
    id: 'main-prior-request',
    content: 'First establish the repository constraints.',
  });
  const priorMainReply = new AIMessage({
    id: 'main-prior-reply',
    content: 'The repository constraints are established.',
  });
  const currentMainRequest = new HumanMessage({
    id: 'main-current-request',
    content: 'Inspect the repository and implement the required changes.',
  });
  const currentMainContext = new AIMessage({
    id: 'main-current-context',
    content: 'The current repository constraint remains user-visible context.',
  });
  const resolvedGoal = randomUUID();
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'continue-current',
      name: 'review_current',
      args: { completed: false, reason: 'Complete the missing current-task work.', },
    }],
    nextTask: { capability: 'explore', objective: 'Inspect repository dependencies.' },
  }]);

  await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary',
      runId: 'run-current', inputId: 'returned-inspection', userRequest: resolvedGoal,
      currentTask: {
        delegationId: 'delegation-current',
        runId: 'run-current',
        capability: 'explore',
        task: 'Inspect repository dependencies.',
      },

      messages: [...[
        priorMainRequest,
        priorMainReply,
        currentMainRequest,
        currentMainContext,
        privateLaneMessage,
        currentAnnounce,
      ], ...[{ messageId: 'announce-current', result: currentAnnounce.text }].map((attempt) => createDeliveryResult({
        id: 'announce:' + attempt.messageId, sourceLane: 'capability:explore' as const, delegationId: 'delegation-current', runId: 'run-current', task: 'Inspect repository dependencies.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
      }))],
      remainingPlan: [{
        capability: 'general',
        objective: 'Implement the verified dependency changes.',
      }],
    }),
  );

  const invocationText = model.invocations[0]?.map(readMessageText).join('\n') ?? '';
  const projectedEvidence = model.invocations[0]?.find((message) => ToolMessage.isInstance(message) && message.name === 'delegate_capability');
  assert.ok(projectedEvidence && ToolMessage.isInstance(projectedEvidence));
  assert.equal(JSON.parse(projectedEvidence.text).delivery.text, currentAnnounce.text);
  assert.doesNotMatch(invocationText, /completion_reason=/);
  assert.match(invocationText, /Inspect repository dependencies\./);
  assert.match(invocationText, /dependency evidence is missing/);
  assert.equal(model.invocations[0]?.some((message) => message.id === 'announce-current'), false);
  assert.equal(currentAnnounce.content, 'The repository inspection is incomplete; dependency evidence is missing.');
  assert.equal(model.invocations[0]?.includes(privateLaneMessage), false);
  assert.equal(model.invocations[0]?.some((message) =>
    readMessageText(message).includes('PRIVATE_RAW_EXECUTOR_TRANSCRIPT')), false);
  assert.equal(model.invocations[0]?.includes(priorMainRequest), true);
  assert.equal(model.invocations[0]?.includes(priorMainReply), true);
  assert.equal(model.invocations[0]?.includes(currentMainRequest), true);
  assert.equal(model.invocations[0]?.includes(currentMainContext), true);
  const runContext = model.invocations[0]?.find((message) => message.id?.startsWith('supervisor-context:'));
  assert.ok(runContext instanceof HumanMessage);
  assert.ok(!invocationText.includes(resolvedGoal));
  const disclosed = catalog.entries.find(entry => entry.capabilityName === 'explore')!;
  assert.ok(runContext.text.includes(disclosed.description));
  assert.ok(runContext.text.includes(disclosed.content.trim()));
  const progress = model.invocations[0].at(-1);
  assert.ok(HumanMessage.isInstance(progress));
  assert.equal(progress.id, 'supervisor-progress:run-current:returned-inspection');
  assert.ok(progress.text.includes('explore'));
  assert.ok(progress.text.includes('Inspect repository dependencies.'));
  assert.ok(progress.text.includes('Implement the verified dependency changes.'));
  assert.ok(!progress.text.includes(currentAnnounce.text));
});

test('Supervisor identifies the configured default without preloading its document', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary work.',
      instructions: 'Use general tools.',
    }),
    specialist_planning: capabilityDocument({
      name: 'specialist_planning',
      description: 'Plan specialist work.',
      instructions: 'Decompose the goal and prepare specialist proposals.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{
          capability: 'specialist_planning',
          objective: 'Create a concrete proposal.',
        }],
      },
    },
  }]);

  const result = await createRunSupervisorAgent({
    model,
    defaultCapabilityName: 'specialist_planning',
  }).invoke(supervisorInput(catalog, {
    capabilityDisclosure: createCapabilityDisclosureState({
      catalog,

    }),
  }));

  assert.deepEqual(commandOnly(result), {
    name: 'submit_work', args: {
      source: 'plan',
      tasks: [{
        capability: 'specialist_planning',
        objective: 'Create a concrete proposal.',
      }]
    }
  });
  const supervisorInputMessage = model.invocations[0]?.find(
    (message) => message instanceof HumanMessage,
  );
  assert.ok(supervisorInputMessage instanceof HumanMessage);
  assert.match(
    readMessageText(supervisorInputMessage),
    /<capability name="specialist_planning">/,
  );
  assert.match(readMessageText(supervisorInputMessage), /Plan specialist work/);
  assert.doesNotMatch(readMessageText(supervisorInputMessage), /prepare specialist proposals/);
  assert.doesNotMatch(readMessageText(supervisorInputMessage), /Use general tools/);
});

test('an explicit second details discloses a specific Capability after a miss', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Inspect code structure and risks.',
      instructions: 'Investigate the repository and report evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const details = (id: string, names: string[]) => ({
    id,
    name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
    args: { names },
  });
  const model = new ScriptedSupervisorModel([
    { toolCalls: [details('details-miss', ['auth'])] },
    { toolCalls: [details('details-exact', ['explore'])] },
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'explore',
            objective: 'Inspect the auth module structure and risks.',
          }],
        },
      },
    },
  ]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );

  assert.deepEqual(commandOnly(result), {
    name: 'submit_work', args: {
      source: 'plan',
      tasks: [{
        capability: 'explore',
        objective: 'Inspect the auth module structure and risks.',
      }]
    }
  });
  const detailsResults = [...new Map(
    model.invocations.flat().filter(
      (message): message is ToolMessage => ToolMessage.isInstance(message)
        && message.name === RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
    ).map((message) => [message.tool_call_id, JSON.parse(String(message.content))]),
  ).values()];
  assert.deepEqual(detailsResults[0].documents, []);
  assert.deepEqual(detailsResults[0].alreadyDisclosed, []);
  assert.deepEqual(detailsResults[0].unknownNames, ['auth']);
  assert.deepEqual(detailsResults[1].documents.map((document: { capabilityName: string }) => document.capabilityName), ['explore']);

});

test('General is disclosed through the same details path as other Capabilities', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Inspect code structure and risks.',
      instructions: 'Investigate the repository and report evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'details-default-only',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['general'] },
    }],
  }, {
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{
          capability: 'general',
          objective: 'Complete the ordinary workspace task.',
        }],
      },
    },
  }]);

  await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));

  const detailsResult = model.invocations[1]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.tool_call_id === 'details-default-only');
  assert.ok(ToolMessage.isInstance(detailsResult));
  const payload = JSON.parse(String(detailsResult.content));
  assert.equal(payload.documents?.length, 1);
  assert.deepEqual(
    payload.documents.map((doc: { capabilityName: string }) => doc.capabilityName),
    ['general'],
  );
  assert.deepEqual(
    [...payload.alreadyDisclosed, ...payload.documents.map((doc: { capabilityName: string }) => doc.capabilityName)],
    ['general'],
  );
  assert.equal(typeof payload.guidance, 'string');
});

test('a boundary details does not redisclose its active Capability', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Inspect release readiness without publishing packages.',
      instructions: 'Report readiness evidence; do not publish packages.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'boundary-details-miss',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['publish'] },
    }],
  }, { content: '当前没有可用的 Capability。' }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary', inputId: 'human:run-test',
      currentTask: {
        delegationId: 'delegation-1',
        runId: 'run-1',
        capability: 'explore',
        task: 'Inspect package release readiness.',
      },
      remainingPlan: [],
    }),
  );

  assert.deepEqual(commandOnly(result), {
    reply: '当前没有可用的 Capability。',
  });
  const detailsResult = model.invocations[1]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.name === RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME);
  assert.ok(ToolMessage.isInstance(detailsResult));
  const payload = JSON.parse(String(detailsResult.content));
  assert.deepEqual(payload.documents, []);
  assert.deepEqual(payload.documents.map((doc: { capabilityName: string }) => doc.capabilityName), []);
  assert.deepEqual(
    result.capabilityDisclosure?.disclosedCapabilityNames,
    ['explore'],
  );
});

test('a boundary can disclose a non-active Capability after a miss', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories and report evidence.',
      instructions: 'Inspect the repository without editing documents.',
    }),
    document_writer: capabilityDocument({
      name: 'document_writer',
      description: 'Create and update project documents.',
      instructions: 'Apply evidence-backed documentation changes.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const details = (id: string, names: string[]) => ({
    id,
    name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
    args: { names },
  });
  const model = new ScriptedSupervisorModel([
    { toolCalls: [details('boundary-miss', ['issue status'])] },
    { toolCalls: [details('boundary-exact', ['document_writer'])] },
    { content: 'The document writer is available.' },
  ]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary', inputId: 'human:run-test',
      currentTask: {
        delegationId: 'delegation-1',
        runId: 'run-1',
        capability: 'explore',
        task: 'Read the current issue status.',
      },
      remainingPlan: [],
    }),
  );

  assert.deepEqual(commandOnly(result), { reply: 'The document writer is available.' });
  const firstSearchResult = model.invocations[1]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.tool_call_id === 'boundary-miss');
  assert.ok(ToolMessage.isInstance(firstSearchResult));
  const firstPayload = JSON.parse(String(firstSearchResult.content));
  assert.deepEqual(firstPayload.documents.map((doc: { capabilityName: string }) => doc.capabilityName), []);
  const secondSearchResult = model.invocations[2]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.tool_call_id === 'boundary-exact');
  assert.ok(ToolMessage.isInstance(secondSearchResult));
  const secondPayload = JSON.parse(String(secondSearchResult.content));
  assert.deepEqual(
    secondPayload.documents.map((doc: { capabilityName: string }) => doc.capabilityName),
    ['document_writer'],
  );
  assert.deepEqual(
    result.capabilityDisclosure?.disclosedCapabilityNames,
    ['explore', 'document_writer'],
  );
});

test('a Boundary details does not redisclose its seeded active General', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete and verify the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'details-active-default',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['general'] },
    }],
  }, {
    toolCalls: [{
      id: 'continue-active-default',
      name: 'review_current',
      args: { completed: false, reason: 'Complete the missing current-task work.', },
    }],
    nextTask: { capability: 'general', objective: 'Complete the ordinary workspace task.' },
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary', inputId: 'human:run-test',
      currentTask: {
        delegationId: 'delegation-general',
        runId: 'run-general',
        capability: 'general',
        task: 'Complete the ordinary workspace task.',
      },
      remainingPlan: [],
    }),
  );

  assert.deepEqual(commandOnly(result), {
    name: 'review_current', args: {
      completed: false,
      reason: 'Complete the missing current-task work.'
    }
  });
  const detailsResult = model.invocations[1]?.find((message) =>
    ToolMessage.isInstance(message)
    && message.tool_call_id === 'details-active-default');
  assert.ok(ToolMessage.isInstance(detailsResult));
  const payload = JSON.parse(String(detailsResult.content));
  assert.deepEqual(payload.documents, []);
  assert.deepEqual(payload.documents.map((doc: { capabilityName: string }) => doc.capabilityName), []);
  assert.deepEqual([...payload.alreadyDisclosed, ...payload.documents.map((doc: { capabilityName: string }) => doc.capabilityName)], ['general']);
});

test('Supervisor returns to Answer after one capability_details without general', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repository evidence.',
      instructions: 'Inspect available evidence and report findings.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      toolCalls: [{
        id: 'grep-answer-1',
        name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
        args: { names: ['explore'] },
      }],
    },
    { content: '当前没有可用的 Capability。' },
  ]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );

  assert.deepEqual(commandOnly(result), {
    reply: '当前没有可用的 Capability。',
  });
});

test('a submitted plan submits once without a final ordinary-text reply', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const submittedTasks = [{
    capability: 'general',
    objective: 'Apply the requested repository change, verify it, and report the result.',
  }];
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'plan',
      args: { source: 'plan', tasks: submittedTasks },
    },
  }, {
    content: 'The plan has been submitted.',
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );

  assert.deepEqual(commandOnly(result), { name: 'submit_work', args: { source: 'plan', tasks: submittedTasks } });
  assert.equal(model.invocations.length, 1);
});

test('Supervisor returns natural final text without a second generation', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    content: '开始执行计划任务：Apply the requested repository change and verify it。',
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );

  assert.ok(supervisorReply(result));
  assert.equal('reply' in result, false);

  assert.equal(model.invocations.length, 1);
  assert.equal('messageUpdates' in result, false);
});

test('Supervisor can return bounded facts to Answer without submitting a plan', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect files and report evidence.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'grep',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['unrelated task'] },
    }],
  }, { content: '当前没有可用的 Capability。' }]);

  const result = await createRunSupervisorAgent({ model })
    .invoke(supervisorInput(catalog));

  assert.deepEqual(commandOnly(result), {
    reply: '当前没有可用的 Capability。',
  });
  assert.equal(model.boundToolNames.includes('report_unavailable'), false);
  assert.deepEqual(model.structuredOutputCapabilityEnums, []);
});

test('an unknown Capability returns feedback and a corrected plan can be committed', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    {
      structuredOutput: {
        kind: 'plan',
        args: submitArgs('missing'),
      },
      nextTask: null,
    },
    {
      structuredOutput: {
        kind: 'plan',
        args: {
          source: 'plan',
          tasks: [{
            capability: 'general',
            objective: 'Research the repository and prepare the review.',
          }],
        },
      },
    },
  ]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );
  assert.ok(result.messages.some(m => ToolMessage.isInstance(m) && m.status === 'error'));
  assert.equal(result.work, 'plan');
  assert.equal(result.runSupervisorState.plan[0].capability, 'general');
  assert.equal(model.invocations.length, 2);
});

test('invalid discovery arguments return a tool error for the calling model', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'invalid-details',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['x'.repeat(201)] },
    }],
  }, {
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{
          capability: 'general',
          objective: 'Complete the ordinary task.',
        }],
      },
    },
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));
  assert.equal(model.invocations.length, 2);
  const errorResult = model.invocations[1].find((message) => ToolMessage.isInstance(message) && message.tool_call_id === 'invalid-details');
  assert.ok(errorResult);
  assert.match(errorResult.text, /Error|200|schema/);
  assert.ok(result);
});

test('an empty catalog can return truthful facts to Answer', async (t) => {
  const catalog = createTestCatalog({});
  const model = new ScriptedSupervisorModel([{ content: '当前没有可用的 Capability。' }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog),
  );

  assert.equal(model.structuredOutputToolNames.size, 2);
  assert.equal(model.structuredOutputToolNames.has('plan'), true);
  assert.equal(model.structuredOutputToolNames.has('advance'), true);
  assert.equal(model.boundToolNames.includes('report_unavailable'), false);
  assert.deepEqual(commandOnly(result), {
    reply: '当前没有可用的 Capability。',
  });
});

test('review rejects a plan mutation before discovery or dispatch', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect repository evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'invalid-review', name: 'review_current', args: {
        completed: true, reason: 'Current task verified.', reply: 'Done.', remainingPlan: [],
      }
    }],
  }]);
  const fullHandoff = `Research completed. ${'Evidence detail. '.repeat(40)}Final constraint: preserve the public API.`;

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary',
      currentTask: {
        delegationId: 'delegation-1',
        runId: 'run-1',
        capability: 'explore',
        task: 'Research the repository.',
      },

      messages: [...[new AIMessage(fullHandoff)], ...[{ messageId: 'announce-1', result: 'Current execution evidence.' }].map((attempt) => createDeliveryResult({
        id: 'announce:' + attempt.messageId, sourceLane: 'capability:explore' as const, delegationId: 'delegation-1', runId: 'run-1', task: 'Research the repository.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
      }))],
      remainingPlan: [{
        capability: 'general',
        objective: 'Prepare the review from the findings.',
      }],
    }),
  );
  const error = result.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'invalid-review') as ToolMessage;
  assert.equal(error.status, 'error');
  assert.equal(result.work, 'plan');
  assert.ok(result.runSupervisorState.plan.every(task => task.status === 'pending'));
  assert.equal(result.messages.some(m => AIMessage.isInstance(m) && m.tool_calls?.some(call => call.name === 'delegate_capability')), false);
});

test('a plan completed in this run can be revised to add work', async () => {
  const catalog = createTestCatalog({ general: 'Handle ordinary tasks.' });
  const previous = { id: 'issue-status', capability: 'general', objective: 'Read issue #587.', status: 'completed' as const };
  const followUp = { capability: 'general', objective: 'Update the README for issue #587.' };
  const args = { tasks: [followUp], reason: 'The README needs updating.', currentTask: 'replace' };
  const model = new ScriptedSupervisorModel([{ toolCalls: [{ id: 'revise', name: 'adjust_plan', args }] }]);
  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog, {
    mode: 'boundary', state: { runId: 'run-test', goal: 'Resolve issue #587.', plan: [previous] },
  }));
  const [completed, pending] = result.runSupervisorState.plan;
  assert.deepEqual(completed, previous);
  assert.deepEqual(pending, { ...followUp, id: workItemId('run-test', 'revise'), status: 'pending' });
  const call = readCapabilityExecutionCall(result.messages.at(-1)!);
  assert.deepEqual(call?.call.args, { briefing: 'Execute the current objective.' });
  assert.equal(result.runPendingDelegation?.item.id, pending.id);
});

test('boundary Supervisor continues without replacing the active task', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect repository evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'continue-current',
      name: 'review_current',
      args: { completed: false, reason: 'Complete the missing current-task work.', },
    }],
    nextTask: { capability: 'explore', objective: 'Inspect the repository.' },
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary',
      currentTask: {
        delegationId: 'delegation-1',
        runId: 'run-1',
        capability: 'explore',
        task: 'Inspect the repository.',
      },

      messages: [...[new AIMessage('The dependency evidence is still incomplete.')], ...[{ messageId: 'announce-1', result: 'Current execution evidence.' }].map((attempt) => createDeliveryResult({
        id: 'announce:' + attempt.messageId, sourceLane: 'capability:explore' as const, delegationId: 'delegation-1', runId: 'run-1', task: 'Inspect the repository.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
      }))],
    }),
  );

  assert.deepEqual(commandOnly(result), {
    name: 'review_current', args: {
      completed: false,
      reason: 'Complete the missing current-task work.'
    }
  });
  assert.equal(model.invocations.length, 1);
});

test('entry Supervisor can request a user-owned choice with a structured question', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete and verify the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{ content: 'Should I deploy to production or staging?' }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      userRequest: 'Deploy the service to production or staging; I will choose the target.',
    }),
  );

  assert.deepEqual(commandOnly(result), {
    reply: 'Should I deploy to production or staging?',
  });
  assert.equal(model.invocations.length, 1);
});

test('boundary Supervisor can stop for user confirmation with a structured question', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete and verify the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([{ content: 'Should I review PR #663 instead?' }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary',
      currentTask: {
        delegationId: 'delegation-review-662',
        runId: 'run-review-662',
        capability: 'general',
        task: 'Review PR #662.',
      },

      messages: [...[new AIMessage(
        'PR #662 does not exist. PR #663 may be related but is not the requested target.',
      )], ...[{ messageId: 'announce-review-662', result: 'Current execution evidence.' }].map((attempt) => createDeliveryResult({
        id: 'announce:' + attempt.messageId, sourceLane: 'capability:general' as const, delegationId: 'delegation-review-662', runId: 'run-review-662', task: 'Review PR #662.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
      }))],
    }),
  );

  assert.deepEqual(commandOnly(result), {
    reply: 'Should I review PR #663 instead?',
  });
  assert.equal(model.invocations.length, 1);
});

test('boundary Supervisor exposes plan, review, adjustment and execution tools', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect repository evidence.',
    }),
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const tasks = [{
    capability: 'general',
    objective: 'Implement the change supported by the accepted investigation.',
  }];
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'advance',
      args: { tasks },
    },
    nextTask: tasks[0],
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(
    supervisorInput(catalog, {
      mode: 'boundary', remainingPlan: tasks,
      currentTask: {
        delegationId: 'delegation-1',
        runId: 'run-1',
        capability: 'explore',
        task: 'Inspect the repository.',
      },

      messages: [...[new AIMessage(
        'The investigation is complete and identifies the required change.',
      )], ...[{ messageId: 'announce-1', result: 'Current execution evidence.' }].map((attempt) => createDeliveryResult({
        id: 'announce:' + attempt.messageId, sourceLane: 'capability:explore' as const, delegationId: 'delegation-1', runId: 'run-1', task: 'Inspect the repository.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
      }))],
    }),
  );

  assert.deepEqual(commandOnly(result), {
    name: 'review_current', args: {
      completed: true,
      reason: 'Current task delivery is evidenced.'
    }
  });
  assert.equal(model.invocations.length, 1);
  assertSupervisorTools(model.boundToolNameHistory);
});

test('oversized discovery returns a tool error and the Supervisor continues from the manifest', async (t) => {
  const catalog = createTestCatalog({
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'Inspect files and report evidence.',
    }),
  });
  const model = new ScriptedSupervisorModel([{
    toolCalls: [{
      id: 'grep',
      name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['explore'] },
    }],
  }, { content: 'I will plan from the manifest.' }]);

  const result = await createRunSupervisorAgent({
    model,
    maxDocumentReadBytes: 1,
  }).invoke(supervisorInput(catalog));

  assert.equal(supervisorReply(result), 'I will plan from the manifest.');
  const feedback = model.invocations[1].find((message) => ToolMessage.isInstance(message) && message.tool_call_id === 'grep');
  assert.ok(ToolMessage.isInstance(feedback));
  assert.equal(feedback.status, 'error');
  assert.deepEqual(JSON.parse(feedback.text).notDisclosed, ['explore']);
  assert.deepEqual(result.capabilityDisclosure.disclosedCapabilityNames, []);
});

test('oversized persisted disclosure stops without dropping documents or retrying', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary tasks.',
      instructions: 'Complete the requested work.',
    }),
    explore: capabilityDocument({
      name: 'explore',
      description: 'Investigate repositories.',
      instructions: 'EXPLORE_ONLY '.repeat(25),
    }),
    writer: capabilityDocument({
      name: 'writer',
      description: 'Write long reports.',
      instructions: 'WRITER_ONLY '.repeat(25),
    }),
  });
  const model = new ScriptedSupervisorModel([{
    structuredOutput: {
      kind: 'plan',
      args: {
        source: 'plan',
        tasks: [{
          capability: 'general',
          objective: 'Complete the requested work.',
        }],
      },
    },
  }]);
  const initialDisclosure = {
    ...createCapabilityDisclosureState({
      catalog,

    }),
    disclosedCapabilityNames: ['general', 'explore', 'writer'],

  };

  await assert.rejects(createRunSupervisorAgent({ model, maxDocumentReadBytes: 600 })
    .invoke(supervisorInput(catalog, { capabilityDisclosure: initialDisclosure })),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'supervisor_discovery_limit_reached');
  assert.equal(model.invocations.length, 0);
  assert.deepEqual(initialDisclosure.disclosedCapabilityNames, ['general', 'explore', 'writer']);
});

test('Supervisor returns natural text without a control proposal', async (t) => {
  const catalog = createTestCatalog({});
  const model = new ScriptedSupervisorModel([{
    content: 'The user needs to choose a target first.',
  }]);

  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));
  assert.ok(supervisorReply(result));
  assert.equal('reply' in result, false);

  assert.ok(typeof supervisorReply(result) === 'string');
  assert.equal(model.invocations.length, 1);
  assert.equal('messageUpdates' in result, false);
});

test('boundary natural text leaves acceptance to the root control protocol', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({
      name: 'general',
      description: 'Handle ordinary workspace tasks.',
      instructions: 'Complete the requested work.',
    }),
  });
  const model = new ScriptedSupervisorModel([
    { content: 'The current task should be handed over.' },
  ]);

  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog, {
    mode: 'boundary',
    userRequest: 'Finish the remaining request.',
    currentTask: {
      delegationId: 'delegation-1',
      runId: 'run-1',
      capability: 'explore',
      task: 'Inspect the repository.',
    },
  }));

  assert.ok(supervisorReply(result));
  assert.equal('reply' in result, false);

  assert.ok(typeof supervisorReply(result) === 'string');
  assert.equal('messageUpdates' in result, false);
});

test('Supervisor Agent accepts a response after the former 60-second deadline', async (t) => {
  const catalog = createTestCatalog({});
  const model = new ScriptedSupervisorModel([{ content: '当前没有可用的 Capability。' }]);
  const generate = model._generate.bind(model);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(model, '_generate', async (messages: BaseMessage[]) => {
    t.mock.timers.tick(60_001);
    return generate(messages);
  });

  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));
  assert.deepEqual(commandOnly(result), { reply: '当前没有可用的 Capability。' });
});

test('Supervisor Agent preserves caller cancellation during a model invocation', async (t) => {
  const catalog = createTestCatalog({});
  const controller = new AbortController();
  const reason = new Error('User interrupted the run.');
  const model = new AbortableSupervisorModel({});
  model.onStarted = () => controller.abort(reason);

  await assert.rejects(
    createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog), {
      signal: controller.signal,
    }),
    (error: unknown) => error === reason,
  );
});

test('Supervisor Agent rejects an already cancelled invocation before calling the model', async (t) => {
  const catalog = createTestCatalog({});
  const controller = new AbortController();
  const reason = new Error('User interrupted before execution.');
  controller.abort(reason);
  const model = new AbortableSupervisorModel({});
  model.onStarted = () => assert.fail('Cancelled invocation must not call the model.');

  await assert.rejects(
    createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog), {
      signal: controller.signal,
    }),
    (error: unknown) => error === reason,
  );
});

test('one Supervisor runner reads each invocation context in entry and boundary modes', async (t) => {
  const catalog = createTestCatalog({ explore: 'Execute repository exploration.' });
  const model = new ScriptedSupervisorModel([
    { content: 'No execution available.' },
    { toolCalls: [{ id: 'continue', name: 'review_current', args: { completed: false, reason: 'Complete the missing current-task work.' } }],
      nextTask: { capability: 'explore', objective: 'Continue.' } },
  ]);
  const runner = createRunSupervisorAgent({ model });
  const first = [{ id: 'host:pet', content: randomUUID() }];
  const second = [{ id: 'host:pet', content: randomUUID() }];
  // Invoke from a parent graph so this also verifies framework config propagation.
  const parent = new StateGraph(Annotation.Root({ result: Annotation<unknown>() }))
    .addNode('supervisor', async (_state, config) => ({
      result: await runner.invoke(supervisorInput(catalog), config),
    })).addEdge(START, 'supervisor').addEdge('supervisor', END).compile();
  await parent.invoke({}, { context: { systemPromptSections: first } });
  const config = { tags: [], context: { systemPromptSections: second } };
  await runner.invoke(supervisorInput(catalog, {
    mode: 'boundary', inputId: 'boundary-context-test',
    currentTask: { delegationId: 'context-child', runId: 'run-test', capability: 'explore', task: 'Continue.' },
    messages: [...[], ...[{ messageId: 'context-announce', result: 'Current execution evidence.' }].map((attempt) => createDeliveryResult({
      id: 'announce:' + attempt.messageId, sourceLane: 'capability:explore' as const, delegationId: 'context-child', runId: 'run-test', task: 'Continue.', deliveryId: attempt.messageId, result: attempt.result, createdAt: '2026-09-05T00:00:00Z'
    }))],

  }), config);
  assert.equal(model.invocations.length, 2);
  for (const [index, common] of [first, second].entries()) {
    const message = model.invocations[index][0];
    assert.equal(message.text.split(common[0].content).length - 1, 1);
    assert.equal(message.text.includes((index === 0 ? second : first)[0].content), false);
  }
});

test('Supervisor sees the original message and invocation hints without persisting or reusing the hints', async () => {
  const catalog = createTestCatalog({ explore: 'Execute repository exploration.' });
  const model = new ScriptedSupervisorModel([
    { content: 'No execution requested.' },
    { content: 'No execution requested.' },
  ]);
  const runner = createRunSupervisorAgent({ model });
  const hint = { source: randomUUID(), instruction: randomUUID(), focus: randomUUID() };
  const request = new HumanMessage(randomUUID());
  const input = supervisorInput(catalog, { messages: [request], userRequest: randomUUID() });
  const config = { context: { hint }, tags: [] };
  const first = await runner.invoke({ ...input, hint }, config);
  await runner.invoke(input);
  for (const [index, messages] of model.invocations.entries()) {
    const context = messages.find(message => message.id?.startsWith('supervisor-context:'));
    assert.ok(context);
    assert.ok(messages.some(message => HumanMessage.isInstance(message) && message.text === request.text));
    assert.ok(!messages.some(message => message.text.includes(input.userRequest)));
    for (const value of Object.values(hint)) {
      assert.equal(context.text.includes(value), index === 0);
      assert.equal(messages.map(message => message.text).join('\n').split(value).length - 1, index === 0 ? 1 : 0);
      assert.equal(messages[0].text.includes(value), false);
      assert.equal(first.messages.some(message => message.text.includes(value)), false);
    }
  }
});
test('conflicting controls return tool errors without changing state and allow correction', async (t) => {
  const catalog = createTestCatalog({ general: capabilityDocument({
    name: 'general', description: 'Execute work.', instructions: 'Execute work.',
  }) });
  const proposal = {
    id: 'plan', name: 'submit_work', args: {
      source: 'plan',
      tasks: [{ capability: 'general', objective: 'Execute work.' }],
    }
  };
  for (const toolCalls of [
    [proposal, { ...proposal, id: 'second' }],
    [{ id: 'details', name: 'capability_details', args: { names: ['general'] } }, proposal],
    [proposal, { id: 'delegate', name: 'delegate_capability', args: { briefing: 'Execute the current objective.' } }],
  ]) {
    const model = new ScriptedSupervisorModel([{ toolCalls }, { toolCalls: [{ ...proposal, id: 'corrected', args: { ...proposal.args, reply: 'Plan ready.' } }] }]);
    const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));
    assert.equal(model.invocations.length, 2);
    const errors = model.invocations[1].filter(m => ToolMessage.isInstance(m) && toolCalls.some(call => call.id === m.tool_call_id));
    assert.equal(errors.length, toolCalls.length);
    assert.ok(errors.every(m => ToolMessage.isInstance(m) && m.status === 'error'));
    assert.equal(result.work, 'plan');
    assert.equal(result.runSupervisorState.plan.length, 1);
    assert.equal(result.runSupervisorState.plan[0].objective, 'Execute work.');
    assert.deepEqual(result.capabilityDisclosure.disclosedCapabilityNames, []);
  }
});

test('empty final output follows the protocol error path without a fallback reply', async (t) => {
  const catalog = createTestCatalog({});
  const model = new ScriptedSupervisorModel([{ content: ' ' }]);
  await assert.rejects(createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog)), /must reply or explicitly request execution/);
  assert.equal(model.invocations.length, 1);
});

test('a runaway Supervisor tool loop stops with a notice and keeps the invocation facts', async (t) => {
  const catalog = createTestCatalog({ general: capabilityDocument({
    name: 'general', description: 'Execute work.', instructions: 'Execute work.',
  }) });
  const model = new ScriptedSupervisorModel(Array.from({ length: RUN_SUPERVISOR_RECURSION_LIMIT }, (_, index) => ({
    toolCalls: [{ id: `details-${index}`, name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME, args: { names: ['general'] } }],
  })));
  const input = supervisorInput(catalog);
  // Hosts run with the Root breaker; LangGraph's default 25 would stay the caller's hard limit.
  const result = await createRunSupervisorAgent({ model }).invoke(input, { recursionLimit: ORCHESTRATOR_RECURSION_LIMIT });
  assert.equal(supervisorReply(result), RUN_SUPERVISOR_STEP_LIMIT_NOTICE);
  assert.ok(model.invocations.length >= 10, `expected a usable turn budget, got ${model.invocations.length}`);
  assert.ok(model.invocations.length < RUN_SUPERVISOR_RECURSION_LIMIT);
  assert.equal(result.work, 'plan');
  assert.deepEqual(result.runSupervisorState, input.state);
  assert.deepEqual(result.capabilityDisclosure, input.capabilityDisclosure);
  assert.equal(result.messages.length, 1);
});

test('an independent Supervisor step limit does not promise a saved plan', async () => {
  const catalog = createTestCatalog({ general: capabilityDocument({
    name: 'general', description: 'Inspect a fixture.', instructions: 'Inspect a fixture.',
  }) });
  for (const mode of ['entry', 'boundary'] as const) {
    const model = new ScriptedSupervisorModel(Array.from({ length: RUN_SUPERVISOR_RECURSION_LIMIT }, (_, index) => ({
      toolCalls: [{ id: `details-${index}`, name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME, args: { names: ['general'] } }],
    })));
    const result = await createProductionSupervisor({ model }).invoke({
      ...supervisorInput(catalog), mode, work: 'once',
    }, { recursionLimit: ORCHESTRATOR_RECURSION_LIMIT });
    assert.equal(result.work, 'once');
    assert.equal(supervisorReply(result), '本轮独立任务达到决策步数上限，已结束。');
  }
});

test('details uses exact manifest names and distinguishes new, known, and unknown names', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({ name: 'general', description: 'General work.', instructions: 'Handle work.' }),
    explore: capabilityDocument({ name: 'explore', description: 'Research.', instructions: 'Inspect evidence.' }),
  });
  const model = new ScriptedSupervisorModel([
    { toolCalls: [{ id: 'details-1', name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['general', 'explore', 'research', 'EXPLORE', '../explore'] } }] },
    { toolCalls: [{ id: 'details-2', name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['explore', 'general'] } }] },
    { structuredOutput: { kind: 'plan', args: submitArgs('explore') } },
  ]);
  const input = supervisorInput(catalog);
  const result = await createRunSupervisorAgent({ model }).invoke({ ...input,
    capabilityDisclosure: { ...input.capabilityDisclosure, disclosedCapabilityNames: ['general'] },
  });
  const payload = (index: number, id: string) => JSON.parse(String(model.invocations[index].find((message) =>
    ToolMessage.isInstance(message) && message.tool_call_id === id)?.content));
  const first = payload(1, 'details-1');
  assert.deepEqual(first.documents.map((document: { capabilityName: string }) => document.capabilityName), ['explore']);
  assert.deepEqual(first.alreadyDisclosed, ['general']);
  assert.deepEqual(first.unknownNames, ['research', 'EXPLORE', '../explore']);
  const second = payload(2, 'details-2');
  assert.deepEqual(second.documents, []);
  assert.deepEqual(second.alreadyDisclosed, ['explore', 'general']);
  assert.deepEqual(second.unknownNames, []);
});

test('detail reads start from this invocation disclosure without inheriting another invocation state', async () => {
  const firstCatalog = createTestCatalog({ general: 'General work.', explore: 'Inspect evidence.' });
  const secondCatalog = createTestCatalog({ general: 'Updated general work.' });
  const details = (id: string) => ({
    toolCalls: [{ id, name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME,
      args: { names: ['general', 'explore'] } }],
  });
  const model = new ScriptedSupervisorModel([
    details('first-details'), { content: 'First answer.' },
    details('second-details'), { content: 'Second answer.' },
  ]);
  const runner = createRunSupervisorAgent({ model });
  const firstBase = supervisorInput(firstCatalog);
  const firstInput = { ...firstBase, capabilityDisclosure: {
    ...firstBase.capabilityDisclosure, disclosedCapabilityNames: ['general'],
  } };
  const first = await runner.invoke(firstInput);
  const second = await runner.invoke(supervisorInput(secondCatalog));
  assert.deepEqual(firstInput.capabilityDisclosure.disclosedCapabilityNames, ['general']);
  assert.deepEqual(first.capabilityDisclosure.disclosedCapabilityNames, ['general', 'explore']);
  assert.deepEqual(second.capabilityDisclosure.disclosedCapabilityNames, ['general']);
  const read = (index: number, id: string) => JSON.parse(String(model.invocations[index].find((message) =>
    ToolMessage.isInstance(message) && message.tool_call_id === id)?.content));
  assert.deepEqual(read(1, 'first-details').alreadyDisclosed, ['general']);
  assert.deepEqual(read(3, 'second-details').alreadyDisclosed, []);
  assert.deepEqual(read(3, 'second-details').unknownNames, ['explore']);
});

test('repeated empty detail reads do not close disclosure and parallel names merge without loss', async (t) => {
  const catalog = createTestCatalog({
    general: capabilityDocument({ name: 'general', description: 'General work.', instructions: 'Handle work.' }),
    explore: capabilityDocument({ name: 'explore', description: 'Research.', instructions: 'Inspect evidence.' }),
  });
  const details = (id: string, names: string[]) => ({ id, name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME, args: { names } });
  const model = new ScriptedSupervisorModel([
    ...Array.from({ length: 4 }, (_, i) => ({ toolCalls: [details(`missing-${i}`, ['missing'])] })),
    { toolCalls: [details('parallel-general', ['general']), details('parallel-explore', ['explore'])] },
    { toolCalls: [details('known-again', ['general', 'explore'])] },
    { structuredOutput: { kind: 'plan', args: submitArgs('explore') } },
  ]);
  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog), {
    // This scenario deliberately exercises eight model turns plus middleware nodes.
    recursionLimit: 100,
  });
  assert.deepEqual([...result.capabilityDisclosure!.disclosedCapabilityNames].sort(), ['explore', 'general']);
  assert.deepEqual(Object.keys(result.capabilityDisclosure!).sort(), ['disclosedCapabilityNames', 'registryDigest']);
  for (let i = 0; i < 4; i++) {
    const response = model.invocations[i + 1].find((message) => ToolMessage.isInstance(message) && message.tool_call_id === `missing-${i}`);
    const payload = JSON.parse(String(response?.content));
    assert.deepEqual(payload.unknownNames, ['missing']);
    assert.deepEqual(payload.documents, []);
  }
  const repeated = model.invocations[6].find((message) => ToolMessage.isInstance(message) && message.tool_call_id === 'known-again');
  const payload = JSON.parse(String(repeated?.content));
  assert.deepEqual(payload.documents, []);
  assert.deepEqual(payload.alreadyDisclosed, ['general', 'explore']);
});

test('adjust_plan accepts a fresh plan, an adopted plan and one created in the same Supervisor turn', async () => {
  const catalog = createTestCatalog({ general: 'Repository execution.', writer: 'Write reports.' });
  const initial = { capability: 'general', objective: 'Publish the old report.' };
  const revised = { capability: 'writer', objective: 'Prepare a private report.' };
  const goal = 'Prepare the report.';
  const revision = { adjustedGoal: 'Prepare a private report for the corrected repository.',
    reason: 'The user corrected the repository and cancelled publication.', currentTask: 'replace' };
  const args = { tasks: [revised], ...revision };

  for (const scenario of ['empty-entry', 'created-at-entry', 'adopted-at-boundary'] as const) {
    const input = supervisorInput(catalog, scenario === 'adopted-at-boundary'
      ? { mode: 'boundary', state: { runId: 'run-test', goal, plan: [{ ...initial, id: 'initial', status: 'pending' }] } }
      : { userRequest: goal });
    const model = new ScriptedSupervisorModel([
      ...(scenario === 'created-at-entry' ? [{ toolCalls: [{ id: 'create', name: 'submit_work',
        args: { source: 'plan', tasks: [initial] } }], nextTask: null }] : []),
      { toolCalls: [{ id: 'revise', name: 'adjust_plan', args }], nextTask: revised },
    ]);
    const result = await createRunSupervisorAgent({ model }).invoke(input);
    assertSupervisorTools(model.boundToolNameHistory);
    const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'revise');
    assert.ok(ToolMessage.isInstance(receipt));
    assert.notEqual(receipt.status, 'error');
    assert.equal(result.runSupervisorState.goal, goal);
    assert.equal(result.runSupervisorState.adjustedGoal, revision.adjustedGoal);
    assert.deepEqual(JSON.parse(receipt.text), { plan: result.runSupervisorState });
    const call = readCapabilityExecutionCall(result.messages.at(-1)!);
    assert.deepEqual(call?.call.args, { briefing: 'Execute the current objective.' });
    assert.deepEqual(result.runPendingDelegation?.item, { id: result.runSupervisorState.plan.at(-1)!.id, ...revised });
    assert.equal(result.runPendingDelegation?.goal, revision.adjustedGoal);
  }
});

test('empty Entry and active Plan share the same system, tools and run context', async () => {
  const catalog = createTestCatalog({ general: capabilityDocument({
    name: 'general', description: 'Execute work.', instructions: 'Execute work.',
  }) });
  const prior = setAgentMessageMetadata(new HumanMessage({ id: 'prior', content: 'Earlier request.' }), { runId: 'run-old' });
  const current = setAgentMessageMetadata(new HumanMessage({ id: 'current', content: 'Current request.' }), { runId: 'run-test' });
  const model = new ScriptedSupervisorModel([{ content: 'First reply.' }, { content: 'Second reply.' }]);
  const runner = createRunSupervisorAgent({ model });
  const entry = supervisorInput(catalog, { messages: [prior, current] });
  const boundary = { ...entry, inputId: 'boundary:run-test:1', mode: 'boundary' as const,
    state: { runId: entry.runId, goal: entry.userRequest, plan: [
      { id: 'identity-only-in-state', capability: 'general', objective: 'Inspect the latest evidence.', status: 'pending' as const },
    ] } };
  await runner.invoke(entry);
  await runner.invoke(boundary);
  const [entrySystem, boundarySystem] = model.invocations.map(messages => messages[0]);
  assert.equal(entrySystem.getType(), 'system');
  assert.equal(boundarySystem.text, entrySystem.text);
  assertSupervisorTools(model.boundToolNameHistory);
  const [first, second] = model.invocations.map((messages) => messages.filter((message) => message._getType() !== 'system'));
  for (const messages of [first, second]) {
    assert.deepEqual(messages.slice(0, 3).map((message) => message.id?.split(':')[0] ?? message.id),
      ['prior', 'supervisor-context', 'current']);
  }
  assert.deepEqual(first.map(message => message.id), [prior.id, `supervisor-context:${entry.runId}`, current.id]);
  assert.equal(readMessageText(first[1]), readMessageText(second[1]));
  assert.deepEqual(second.map(message => message.id), [...first.map(message => message.id),
    `supervisor-progress:${boundary.runId}:${boundary.inputId}`]);
  const [item] = boundary.state.plan;
  assert.ok(second.at(-1)!.text.includes(item.objective));
  assert.ok(!second.at(-1)!.text.includes(item.id));
});

test('persisted details work keeps disclosed names, not a second copy of the documents', async (t) => {
  const catalog = createTestCatalog({ general: capabilityDocument({
    name: 'general', description: 'Execute work.', instructions: 'UNIQUE_GENERAL_DOCUMENT_BODY',
  }) });
  const model = new ScriptedSupervisorModel([
    { toolCalls: [{ id: 'details', name: RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME, args: { names: ['general'] } }] },
    { content: 'Which folder should I use?' },
  ]);
  const result = await createRunSupervisorAgent({ model }).invoke(supervisorInput(catalog));
  // The model still saw the full document inside this invocation.
  assert.ok(model.invocations[1].some((message) => ToolMessage.isInstance(message)
    && message.tool_call_id === 'details' && readMessageText(message).includes('UNIQUE_GENERAL_DOCUMENT_BODY')));
  const persisted = result.messages.find((message) => ToolMessage.isInstance(message) && message.name === RUN_SUPERVISOR_CAPABILITY_DETAILS_TOOL_NAME);
  assert.ok(persisted);
  assert.equal(readMessageText(persisted).includes('UNIQUE_GENERAL_DOCUMENT_BODY'), false);
  assert.deepEqual(JSON.parse(readMessageText(persisted)).disclosed, ['general']);
  assert.deepEqual(result.capabilityDisclosure.disclosedCapabilityNames, ['general']);
});
