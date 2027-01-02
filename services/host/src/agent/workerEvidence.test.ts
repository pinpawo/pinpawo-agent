import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  buildOrchestratorRunInput, buildReviewCommand, compileAgentRegistry, createOrchestratorGraph,
  defineInstructionDocument, readCapabilityExecutions, readPendingInterrupt, ReviewPolicies,
} from '@pinpawo/pet-agent';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { planWorkForFixture } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { FileSaver } from '../fileSaver';

function call(name: string, id: string, args: Record<string, unknown> = {}) {
  return new AIMessage({ content: '', tool_calls: [{ name, id, args }] });
}

class Script extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly replies: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>) { super({}); }
  _llmType() { return 'worker-evidence'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const reply = this.replies.shift();
    assert.ok(reply, 'Unexpected model call');
    const message = typeof reply === 'function' ? reply(messages) : reply;
    return { generations: [{ message, text: message.text }] };
  }
}

test('FileSaver resumes approval in the same delegation and starts fresh work from published Notes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => new FileSaver(join(dir, 'checkpoints.json'));
  const task = { capability: 'report', objective: 'Check report pages.' };
  const delegate = (id: string) => (messages: BaseMessage[]) =>
    call('delegate_capability', id, planWorkForFixture(messages, task, `Assignment ${id}`));
  const note = 'Check the original invoice.';
  const invoice = 'Invoice 4541';
  const verified = 'Approval receipt 881';
  const effects: string[] = [];
  const registry = compileAgentRegistry({
    capabilities: [{ name: task.capability, description: task.objective, uses: ['reports'],
      instructions: defineInstructionDocument({ content: task.objective }) }],
    toolkits: [{ name: 'reports', description: task.objective, tools: [{
      tool: tool(() => { effects.push('read'); return invoice; },
        { name: 'read_page', description: 'Read a page.', schema: z.object({ page: z.number() }) }),
    }, {
      tool: tool(() => { effects.push('verify'); return verified; },
        { name: 'verify', description: 'Verify the report.', schema: z.object({}) }),
      review: ReviewPolicies.required({ authorization: 'exact' }),
    }] }],
  });
  const options = { configurable: { thread_id: 'verify', registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' },
  } };
  const subagent = new Script([
    new AIMessage({ content: note, tool_calls: [{ name: 'read_page', id: 'read-7', args: { page: 7 } }] }),
    new AIMessage('Pages read.'), call('verify', 'verify'), new AIMessage('Verified.'), new AIMessage('Reported.'),
  ]);
  const models = {
    answer: new Script([call('plan_request', 'entry', { goal: task.objective }),
      call('continue', 'next'), call('continue', 'report')]),
    act: new Script([
      call('update_plan', 'add', { add: [task] }), delegate('A'), new AIMessage('Ready.'),
      delegate('B'), new AIMessage('Checked.'), delegate('C'), new AIMessage('Done.'),
    ]),
    subagent,
  };
  const graph = () => createOrchestratorGraph({ models, checkpoint: open() });
  const input = (text: string) => buildOrchestratorRunInput([new HumanMessage(text)]);

  await graph().invoke(input(task.objective), options);
  await graph().invoke(input('Verify.'), options);
  const pending = readPendingInterrupt(await graph().getState(options));
  assert.ok(pending);
  assert.deepEqual(effects, ['read']);
  const beforeApproval = subagent.inputs.at(-1)!;
  await graph().invoke(buildReviewCommand(pending, {
    interruptId: pending.interruptId,
    value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'approve' }] },
  }), options);
  const resumed = subagent.inputs.at(-1)!;
  assert.deepEqual(resumed.slice(0, beforeApproval.length).map(m => m.text), beforeApproval.map(m => m.text));
  const receipt = resumed.at(-1);
  assert.ok(receipt && ToolMessage.isInstance(receipt));
  assert.equal(receipt.tool_call_id, 'verify');
  assert.equal(receipt.text, verified);

  await open().collectThreadGarbage(options.configurable.thread_id);
  const output = await graph().invoke(input('Report.'), options);
  assert.equal(subagent.inputs.length, 5);
  assert.deepEqual(effects, ['read', 'verify']);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(new Set(executions.map(e => e.execution.workItemId)).size, 1);
  assert.equal(new Set(executions.map(e => e.execution.delegationId)).size, 3);
  for (const messages of [beforeApproval, subagent.inputs.at(-1)!]) {
    const briefing = messages.at(-1)!;
    assert.ok(HumanMessage.isInstance(briefing));
    assert.equal(getAgentMessageMetadata(briefing).source, 'delegation_briefing');
    const evidence = briefing.text.slice(briefing.text.indexOf('<worker_evidence'));
    for (const marker of [note, 'read-7', JSON.stringify({ page: 7 }), invoice]) assert.ok(evidence.includes(marker));
    assert.equal(messages.map(m => m.text).join('\n').split(invoice).length, 2, 'publish the result exactly once');
    assert.ok(!messages.some(m => m.text.includes(verified)));
    assert.ok(!messages.some(m => ToolMessage.isInstance(m) && m.name === 'read_page'));
  }
});
