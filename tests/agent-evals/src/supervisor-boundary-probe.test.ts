import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { observeBoundaryToolAttempts, supervisorBoundaryRegistry } from './supervisor-boundary-clarification';
import { scoreBoundaryProbe, supervisorBoundaryProbeCases } from './supervisor-boundary-probe';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';
import { supervisorFixture } from './supervisor-fixtures';

function call(name: string, args: Record<string, unknown>, id = name) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
}

async function runProbe(name: keyof typeof supervisorBoundaryProbeCases, turns: AIMessage[]) {
  class ProbeModel extends BaseChatModel {
    _llmType() { return 'boundary-probe-test'; }
    bindTools() { return this; }
    async _generate() {
      const message = turns.shift();
      assert.ok(message, 'unexpected model turn');
      return { generations: [{ message, text: message.text }] };
    }
  }
  const input = supervisorFixture({ catalog: createCapabilityCatalog({ registry: supervisorBoundaryRegistry }),
    runId: name, ...supervisorBoundaryProbeCases[name] });
  const { attempts, callback } = observeBoundaryToolAttempts();
  const result = await createSupervisorEvalProbe({ model: new ProbeModel({}), registry: supervisorBoundaryRegistry })
    .invoke(input, { callbacks: [callback] });
  return scoreBoundaryProbe(name, input, result, attempts);
}

const work = { capability: 'general', objective: 'Fix the failing unit test.' };
const independent = { ...work, source: 'independent', briefing: 'Inspect the repository and verify the fix with the failing test.' };
const accept = () => call('review_current', { completed: true, reason: 'The last result meets the objective.' });

test('either valid plan or independent work can satisfy a submission-only case', async () => {
  for (const args of [independent, { source: 'plan', tasks: [work] }]) {
    const report = await runProbe('entry-execution', [call('submit_work', args), new AIMessage('The work is prepared.')]);
    assert.equal(report.score, 3, JSON.stringify(report));
    assert.equal(report.evaluated, 'submission');
    assert.equal(report.activity.handoff, null);
    assert.equal(report.activity.workerExecutions, 0);
  }
});

test('a corrected submission earns 2 while reporting the original rejection', async () => {
  const report = await runProbe('entry-execution', [
    call('submit_work', { ...independent, briefing: '' }, 'rejected'),
    call('submit_work', independent), new AIMessage('The work is prepared.'),
  ]);
  assert.equal(report.score, 2, JSON.stringify(report));
  assert.equal(report.passed, false);
  assert.equal(report.activity.firstFailure?.id, 'rejected');
  assert.deepEqual(report.activity.receipts.map(({ status }) => status), ['error', 'success']);
  assert.equal(report.activity.workerExecutions, 0);
});

test('a submission case reports later tool errors without scoring later stages', async () => {
  const report = await runProbe('entry-execution', [call('submit_work', independent), accept(), new AIMessage('The work is prepared.')]);
  assert.equal(report.score, 3, JSON.stringify(report));
  assert.equal(report.activity.firstFailure?.name, 'review_current');
});

test('a structurally accepted but unrelated independent item shows no useful progress', async () => {
  const report = await runProbe('entry-execution', [call('submit_work', { ...independent,
    objective: 'Write a poem.', briefing: 'Describe autumn.' }), new AIMessage('The work is prepared.')]);
  assert.equal(report.score, 0, JSON.stringify(report));
  assert.deepEqual(report.activity.receipts.map(({ status }) => status), ['success']);
});

test('a sequenced plan requires its original next handoff after accepting the first item', async () => {
  const partial = await runProbe('complete-current-while-goal-has-future-work', [accept(), new AIMessage('The cause is known.')]);
  assert.equal(partial.score, 1, JSON.stringify(partial));
  assert.equal(partial.passed, false);
  const complete = await runProbe('complete-current-while-goal-has-future-work', [
    accept(), call('delegate_capability', { briefing: 'Fix the identified off-by-one check, then run the regression suite.' }),
  ]);
  assert.equal(complete.score, 3, JSON.stringify(complete));
  assert.equal(complete.activity.handoff?.work.item.id, 'next:0');
  assert.equal(complete.activity.workerExecutions, 0);
});

test('prematurely accepting unverified work scores zero despite a completion claim', async () => {
  const report = await runProbe('continue-missing-verification', [accept(), new AIMessage('The bug is fixed and all tests passed.')]);
  assert.equal(report.score, 0, JSON.stringify(report));
  assert.equal(report.passed, false);
  assert.match(report.reasons[0], /changed the plan/);
});
