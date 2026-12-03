import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { defineInstructionDocument } from '../../../types/capability';
import { readCapabilityExecutions } from '../executionMessages';
import { readReplyDeliverables } from '../replyDeliverables';
import { compileAgentRegistry } from '../registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../runtime/constants';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { createRunSupervisorAgent } from './agent';
import type { RunSupervisorState } from './state';
import { readCapabilityCall } from './testingExecution';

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
  plan: [{ id: 'old-plan-item', capability: 'verification', objective: 'Old task', status: 'pending' }],
};
const items = [{ capability: 'inspection', objective: 'First candidate' },
  { capability: 'verification', objective: 'Second candidate' }];
const request = 'Verify only the current finding.';

for (const approve of [true, false]) test(`Once: native call selects index one and ${approve ? 'resumes once' : 'stops on denial'} without touching the old plan`, async () => {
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
    call('submit_work', { items }, 'submit'),
    call('delegate_capability', { selection: { source: 'independent', index: 2 }, briefing: 'Wrong index.' }, 'bad'),
    call('delegate_capability', { selection: { source: 'independent', index: 1 }, briefing: 'Verify it.' }, 'native-once'),
    ...(approve ? [new AIMessage('Verified once.')] : []),
  ]);
  const executor = new Model([call('verify_finding', {}, 'inner-check'), ...(approve ? [new AIMessage('Evidence verified.')] : [])]);
  const entry = new Model([]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (input: Parameters<typeof runner.invoke>[0], cfg: Parameters<typeof runner.invoke>[1]) =>
      runner.invoke(input.onceSettled ? input : { ...input, work: 'once' }, cfg) },
  };
  const graph = createOrchestratorGraph(config);
  const opts = { configurable: { thread_id: `once-${approve}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  // Exercise the real Root graph and production Supervisor node without
  // registering an Entry Once tool, which belongs to the next PR.
  const seed = await graph.updateState(opts, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    runUserRequest: request, runSupervisorState: oldPlan }, 'delegationBoundary');
  await graph.invoke(null, { ...opts, configurable: { ...opts.configurable, ...seed.configurable } });
  const paused = await graph.getState(opts);
  assert.deepEqual(paused.values.runSupervisorState, oldPlan);
  assert.equal('independentItems' in paused.values, false);
  assert.ok(!JSON.stringify(paused.values.messages).includes('First candidate'), 'unused work must not leak into Root messages');
  assert.ok(!JSON.stringify(paused.values.messages).includes('submit_work'));
  assert.equal(executions, 0);
  assert.equal(boundaries, 0);
  assert.equal(supervisor.seen.length, 3);
  assert.ok(supervisor.toolNames[0].includes('submit_work'));
  assert.ok(!supervisor.toolNames[0].includes('submit_plan'));
  assert.ok(!supervisor.toolNames[0].includes('review_current'));
  assert.ok(!supervisor.toolNames[0].includes('adjust_plan'));
  assert.ok(supervisor.seen[2].some(m => ToolMessage.isInstance(m) && m.status === 'error' && m.tool_call_id === 'bad'));
  const pending = readCapabilityCall(paused.values);
  assert.equal(pending.id, 'native-once');
  assert.equal(pending.task, 'Second candidate');
  assert.equal(pending.capability, 'verification');
  assert.ok(!('planItemId' in pending));
  assert.equal(executor.seen.length, 1);
  assert.ok(executor.seen[0].some(m => m.text.includes(request) && !m.text.includes(oldPlan.adjustedGoal!)));

  const output = await createOrchestratorGraph(config).invoke(new Command({
    resume: { decisions: [{ reviewId: 'tool-review:verify_finding:inner-check', selectedOptionId: approve ? 'approve' : 'reject' }] },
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
  assert.equal(result.result.reviewDecision, approve ? undefined : 'reject');
  if (approve) {
    assert.equal(supervisor.seen.length, 4);
    assert.ok(!supervisor.toolNames.at(-1)!.includes('delegate_capability'));
    assert.ok(!supervisor.toolNames.at(-1)!.includes('submit_work'));
    assert.equal(output.messages.at(-1)?.text, 'Verified once.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), deliverables);
  } else {
    assert.equal(supervisor.seen.length, 3);
  }
});
