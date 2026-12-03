import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../../src/types/reviewSpec';
import { defineInstructionDocument } from '../../../../src/types/capability';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../../../../src/agent/orchestrator/executionMessages';
import { readPendingInterrupt } from '../../../../src/agent/orchestrator/interrupt';
import { readReplyDeliverables } from '../../../../src/agent/orchestrator/replyDeliverables';
import { compileAgentRegistry } from '../../../../src/agent/orchestrator/registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../../../../src/agent/orchestrator/runtime/constants';
import { createOrchestratorGraph } from '../../../../src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../src/agent/orchestrator/state';
import { createRunSupervisorAgent } from '../../../../src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorRunner } from '../../../../src/agent/orchestrator/runSupervisor/runner';
import type { RunSupervisorState } from '../../../../src/agent/orchestrator/runSupervisor/state';
import { readCapabilityCall } from '../../../support/runSupervisor/execution';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

class Model extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];
  readonly toolNames: string[][] = [];
  constructor(private readonly replies: AIMessage[]) { super({}); }
  _llmType() { return 'tested-supervisor'; }
  bindTools(tools: { name?: string }[]) {
    this.toolNames.push(tools.flatMap(({ name }) => name ? [name] : []));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.seen.push(messages);
    const message = this.replies.shift();
    assert.ok(message, 'unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

const oldPlan: RunSupervisorState = {
  runId: 'old-run', goal: 'Old goal', adjustedGoal: 'Calibrated old goal',
  plan: [
    { id: 'old-completed', capability: 'inspection', objective: 'Previously completed', status: 'completed' },
    { id: 'old-replaced', capability: 'inspection', objective: 'Previously replaced', status: 'superseded' },
    { id: 'old-plan-item', capability: 'verification', objective: 'Old task', status: 'pending' },
    { id: 'old-later', capability: 'inspection', objective: 'Later task', status: 'pending' },
  ],
};
const items = [{ capability: 'inspection', objective: 'First candidate' },
  { capability: 'verification', objective: 'Second candidate' }];
const request = 'Verify only the current finding.';

function enterOnce(supervisor: Model): RunSupervisorRunner {
  const runner = createRunSupervisorAgent({ model: supervisor });
  return { invoke: (input, config) => runner.invoke(input.work === 'once' ? input
    : { ...input, work: 'once', mode: 'entry' }, config) };
}

for (const decision of ['approve', 'reject', 'cancel'] as const) test(`Once: native call selects index one and settles approval with ${decision}`, async () => {
  const approve = decision === 'approve';
  let executions = 0;
  let boundaries = 0;
  const publish = tool(() => {
    executions += 1;
    return 'Verified.';
  }, { name: 'verify_finding', description: 'Verify finding', schema: z.object({}) });
  const deliverables = [{ uri: 'artifact://test/verified.txt' }];
  const registry = compileAgentRegistry({
    toolkits: [{
      name: 'reviewed', description: 'Reviewed work',
      getResult: () => ({ deliverables }),
      tools: [{ tool: publish, review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: 'Verify this finding?' },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }],
    }],
    capabilities: [
      { name: 'inspection', description: 'Inspection', uses: [], instructions: defineInstructionDocument({ content: 'Inspect.' }) },
      { name: 'verification', description: 'Verification', uses: ['reviewed'], instructions: defineInstructionDocument({ content: 'Verify.' }) },
    ],
  });
  const supervisor = new Model([
    call('delegate_capability', { selection: { source: 'independent', index: 0 }, briefing: 'Before submit.' }, 'before-submit'),
    call('submit_work', { items }, 'submit'),
    call('delegate_capability', { briefing: 'Missing selection.' }, 'missing'),
    call('delegate_capability', { selection: { source: 'plan', index: 2 }, briefing: 'Wrong queue.' }, 'wrong-queue'),
    call('delegate_capability', { selection: { source: 'independent', index: 2 }, briefing: 'Wrong index.' }, 'out-of-bounds'),
    call('delegate_capability', { selection: { source: 'independent', index: 1 }, briefing: 'Verify it.' }, 'native-once'),
    ...(approve ? [new AIMessage('Verified once.')] : []),
  ]);
  const executor = new Model([call('verify_finding', {}, 'inner-check'), ...(approve ? [new AIMessage('Evidence verified.')] : [])]);
  const entry = new Model([]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  };
  const graph = createOrchestratorGraph(config);
  const opts = { configurable: { thread_id: `once-${decision}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  // Exercise the real Root graph and production Supervisor node without
  // registering an Entry Once tool, which belongs to the next PR.
  const seed = await graph.updateState(opts, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...opts, configurable: { ...opts.configurable, ...seed.configurable } });
  const paused = await graph.getState(opts);
  assert.deepEqual(paused.values.runSupervisorState, oldPlan);
  assert.equal('independentItems' in paused.values, false);
  assert.ok(!JSON.stringify(paused.values.messages).includes('First candidate'), 'unused work must not leak into Root messages');
  assert.ok(!JSON.stringify(paused.values.messages).includes('submit_work'));
  assert.equal(executions, 0);
  assert.equal(boundaries, 0);
  assert.equal(supervisor.seen.length, 6);
  assert.ok(supervisor.toolNames[0].includes('submit_work'));
  assert.ok(!supervisor.toolNames[0].includes('submit_plan'));
  assert.ok(!supervisor.toolNames[0].includes('review_current'));
  assert.ok(!supervisor.toolNames[0].includes('adjust_plan'));
  const submitted = supervisor.seen[2].find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.tool_call_id === 'submit');
  assert.ok(submitted);
  assert.deepEqual(JSON.parse(submitted.text), {
    source: 'independent', items: items.map((item, index) => ({ ...item, index })),
  });
  const invalidCalls = supervisor.seen[5].filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(invalidCalls.map(message => message.tool_call_id),
    ['before-submit', 'missing', 'wrong-queue', 'out-of-bounds']);
  const pending = readCapabilityCall(paused.values);
  assert.equal(pending.id, 'native-once');
  assert.equal(pending.task, 'Second candidate');
  assert.equal(pending.capability, 'verification');
  assert.ok(!('planItemId' in pending));
  assert.equal(executor.seen.length, 1);
  assert.ok(executor.seen[0].some(m => m.text.includes(request) && !m.text.includes(oldPlan.adjustedGoal!)));

  const review = readPendingInterrupt(paused);
  assert.ok(review);
  const output = await createOrchestratorGraph(config).invoke(new Command({
    resume: { [review.interruptId]: decision === 'cancel' ? { action: 'cancel' }
      : { decisions: [{ reviewId: 'tool-review:verify_finding:inner-check', selectedOptionId: decision }] } },
  }), opts);
  assert.equal(executions, approve ? 1 : 0);
  assert.equal(boundaries, approve ? 1 : 0);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal('independentItems' in output, false);
  assert.equal(entry.seen.length, 0);
  const [result, extra] = readCapabilityExecutions(output.messages);
  assert.equal(extra, undefined);
  assert.equal(result.call.id, pending.id);
  assert.equal(result.execution.independent, true);
  assert.equal(result.execution.task, pending.task);
  assert.equal(result.result.reviewDecision, approve ? undefined : decision);
  if (approve) {
    assert.equal(supervisor.seen.length, 7);
    assert.ok(!supervisor.toolNames.at(-1)!.includes('delegate_capability'));
    assert.ok(!supervisor.toolNames.at(-1)!.includes('submit_work'));
    assert.equal(output.messages.at(-1)?.text, 'Verified once.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), deliverables);
  } else {
    assert.equal(supervisor.seen.length, 6);
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), []);
  }
});

for (const resume of ['missing-delivery', 'capability-unavailable'] as const) test(`Once: ${resume} preserves the old plan and returns a paired failure`, async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: 'verification', description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const supervisor = new Model([
    call('submit_work', { items: [items[1]] }, 'submit'),
    call('delegate_capability', { selection: { source: 'independent', index: 0 }, briefing: 'Verify.' }, 'once-failure'),
    new AIMessage({ content: 'Could not verify this finding.',
      additional_kwargs: { deliverables: [{ uri: 'artifact://invented/result.txt' }] } }),
  ]);
  const executor = new Model(resume === 'missing-delivery' ? [new AIMessage('')] : []);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  });
  let boundaries = 0;
  const options = { configurable: { thread_id: resume, registry, onDelegationComplete: () => { boundaries++; } } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const dispatched = await graph.getState(options);
  assert.deepEqual(dispatched.values.runSupervisorState, oldPlan);
  assert.deepEqual(dispatched.next, ['capability']);
  const output = await graph.invoke(null, resume === 'capability-unavailable'
    ? { configurable: { ...options.configurable, allowedCapabilityNames: [] } }
    : options);

  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runIterationCount, 1);
  assert.equal(output.runTerminalError, null);
  assert.equal(executor.seen.length, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(boundaries, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(supervisor.seen.length, 3);
  assert.deepEqual(supervisor.toolNames.at(-1), ['capability_details']);
  const response = supervisor.seen[2].find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability');
  assert.ok(response);
  assert.equal(response.tool_call_id, 'once-failure');
  assert.equal(response.status, 'error');
  const record = readCapabilityExecutionRecord(response);
  assert.ok(record);
  assert.equal(record.kind, resume === 'missing-delivery' ? 'executed' : 'rejected');
  if (record.kind === 'executed') {
    assert.deepEqual(record.result, { status: 'missing_deliverable', delivery: null });
  }
  const reply = output.messages.at(-1);
  assert.equal(reply?.text, 'Could not verify this finding.');
  assert.deepEqual(readReplyDeliverables(reply), []);
});
