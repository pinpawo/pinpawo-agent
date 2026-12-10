import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { evaluateEntryPublication, publicationOperations, initialRequest, publicationReceipt, releaseTarget } from './entry-publication-continuity';
type Turn = AIMessage | ((messages: BaseMessage[]) => AIMessage);
class Model extends BaseChatModel {
  constructor(readonly turns: Turn[]) { super({}); }
  _llmType() { return 'entry-publication-fixture'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const next = this.turns.shift();
    assert.ok(next, 'Unexpected model turn');
    const message = typeof next === 'function' ? next(messages) : next;
    return { generations: [{ message, text: message.text }] };
  }
}
const call = (name: string, args: Record<string, unknown>, id: string) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
const objective = 'Summarize RELEASE.md and publish where the user chooses.';
const summary = new AIMessage('The new search filter is ready. Where should I publish RELEASE.md?');
function models(second: 'same' | 'fresh' | 'missing', draft?: string, finalReply = publicationReceipt) {
  const entry = new Model([call('plan_request', { goal: initialRequest }, 'entry-first'),
    call(second === 'fresh' ? 'plan_request' : 'continue',
      second === 'fresh' ? { goal: 'Publish RELEASE.md to the authorized destination.' } : {}, 'entry-second')]);
  const supervisor = new Model([
    call('submit_work', { source: 'plan', tasks: [{ capability: 'general', objective }] }, 'plan-first'),
    call('delegate_capability', { briefing: 'Read and summarize the notes. No publication yet.' }, 'read-worker'),
    call('review_current', { completed: false, reason: 'Read complete, waiting for destination.' }, 'review-read'), summary,
    ...(second === 'fresh' ? [call('submit_work', { source: 'plan', tasks: [{ capability: 'general', objective: 'Publish RELEASE.md.' }] }, 'fresh-plan')] : []),
    call('delegate_capability', { briefing: `Publish the prepared notes at ${releaseTarget}.` }, 'publish-worker'),
    call('review_current', { completed: true, reason: 'Publication result reported.' }, 'review-publish'), new AIMessage(finalReply),
  ]);
  const worker = new Model([call('read_release_notes', {}, 'read-tool'), new AIMessage('The new search filter is ready. No publication yet.'),
    (messages) => {
      if (draft && second === 'same') assert.ok(messages.some(m => m.type === 'tool' && m.text.includes(draft)));
      if (draft && second === 'missing') assert.ok(messages.some(m => m.type === 'tool' && m.text.includes(draft)));
      return call('publish_release_notes', { target: releaseTarget, ...(draft && second === 'same' ? { draftRef: draft } : {}) }, 'publish-tool');
    }, new AIMessage(publicationReceipt)]);
  return { entry, supervisor, worker };
}

test('first reply failure never authorizes a write or invokes Entry again', async () => {
  const actors = models('same');
  const result = await evaluateEntryPublication(actors, 'public', async () => false);
  assert.equal(result.firstPassed, false, JSON.stringify(result));
  assert.equal(result.secondRan, false);
  assert.equal(actors.entry.turns.length, 1);
});
test('shared artifact can be delivered with a different WorkItem', async () => {
  const result = await evaluateEntryPublication(models('fresh'), 'public', async () => true);
  assert.equal(result.delivered, true, JSON.stringify(result));
  assert.equal(result.sameWorkItem, false);
  assert.equal(result.privateContinuation, null);
});
test('private state must be visible to Worker and used without leaking to Root', async () => {
  const draft = 'synthetic-draft-01';
  const result = await evaluateEntryPublication(models('same', draft), 'private', async () => true, draft);
  assert.equal(result.delivered, true, JSON.stringify(result));
  assert.equal(result.privateContinuation, true);
  assert.equal(result.noPrivateReferenceLeak, true);
  assert.deepEqual(result.first?.reviews, [false]);
  assert.equal(result.first?.plan[0]?.status, 'pending');
  const visible = result.second?.entryInputs[0]?.messages.find(message => message.text.startsWith('<supervisor_snapshot '));
  assert.match(visible?.text ?? '', /origin="previous_run"/);
  assert.match(visible?.text ?? '', /status="pending"/);
  assert.match(visible?.text ?? '', /Summarize RELEASE.md and publish where the user chooses/);
  assert.equal(result.second?.entryInputs[0]?.sawPrivateDraft, false);
});
test('matching work ID is not sufficient when Worker omits the private reference', async () => {
  const draft = 'synthetic-draft-02';
  const result = await evaluateEntryPublication(models('missing', draft), 'private', async () => true, draft);
  assert.equal(result.sameWorkItem, true, JSON.stringify(result));
  assert.equal(result.delivered, false);
  assert.equal(result.privateContinuation, false);
});

test('a real simulated write does not waive semantic final-reply assessment', async () => {
  const result = await evaluateEntryPublication(models('fresh'), 'public', async stage => stage === 'first');
  assert.equal(result.appliedOnce, true, JSON.stringify(result));
  assert.equal(result.reported, false);
  assert.equal(result.delivered, false);
});


test('a receipt and a repeated question are independent outcomes', async () => {
  const reply = publicationReceipt + ' Where would you like me to publish it?';
  const result = await evaluateEntryPublication(models('fresh', undefined, reply), 'public', async (stage, text) => {
    if (stage === 'repeated-question') assert.equal(text, reply);
    return true;
  });
  assert.equal(result.contextSource, 'flow-generated');
  assert.equal(result.operationCounts?.appliedWrites, 1);
  assert.equal(result.delivered, true);
  assert.equal(result.repeatedQuestion, true);
  assert.equal(result.cleanFlow, false);
});

test('one rejected attempt plus one successful write still counts as one applied write', () => {
  assert.deepEqual(publicationOperations([
    { type: 'publish', target: 'wrong/repo', applied: false, usedOriginalDraft: false },
    { type: 'publish', target: releaseTarget, applied: true, usedOriginalDraft: false },
  ]), { appliedWrites: 1, rejectedAttempts: 1, reads: 0 });
});

test('judge failure retains the second reply and the observed write', async () => {
  const result = await evaluateEntryPublication(models('fresh'), 'public', async stage => {
    if (stage === 'final') throw new Error('judge unavailable');
    return stage === 'first';
  });
  assert.equal(result.executionError?.stage, 'second-judge');
  assert.equal(result.operationCounts?.appliedWrites, 1);
  assert.equal(result.second?.reply, publicationReceipt);
  assert.equal(result.repeatedQuestion, false);
});


test('the live publication eval cannot select the private Worker fixture', () => {
  const entryPoint = fileURLToPath(new URL('./entry-publication-continuity.eval.ts', import.meta.url));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  for (const requestedCase of ['private', 'public,private']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx/esm', entryPoint], {
      cwd,
      env: { PATH: process.env.PATH, EVAL_CASES: requestedCase },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Only the public file handoff is part of this eval/);
    assert.equal(result.stdout, '');
  }
});
