import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePendingInterruptProjection, type HumanReviewPendingInterruptProjection, type ReviewOption } from './review';
import { prepareRejectAll, prepareReviewDecision } from './reviewDecision';

function batch(options: ReviewOption[]): HumanReviewPendingInterruptProjection {
  return { interruptId: 'batch', payload: { kind: 'human_review', interactions: [
    { interactionId: 'a', schemaVersion: 3, view: { kind: 'plain', body: 'A' },
      options: [{ id: 'deny', label: 'Skip', rejectAll: true }] },
    { interactionId: 'b', schemaVersion: 3, view: { kind: 'plain', body: 'B' }, options },
  ] } };
}

test('Reject All requires a unique, explicit, input-free option for each review', () => {
  const reject: ReviewOption = { id: 'reject', label: 'Reject', variant: 'danger' };
  const eligible = { ...reject, rejectAll: true as const };
  const pending = batch([eligible]);
  assert.deepEqual(parsePendingInterruptProjection(pending), pending);
  assert.deepEqual(prepareRejectAll(pending), [
    { interactionId: 'a', selectedOptionId: 'deny' },
    { interactionId: 'b', selectedOptionId: 'reject' },
  ]);
  assert.equal(prepareRejectAll(batch([reject])), null);
  assert.equal(prepareRejectAll(batch([{ ...eligible, input: { kind: 'text', key: 'message' } }])), null);
  assert.equal(prepareRejectAll(batch([eligible, { ...eligible, id: 'other' }])), null);
  for (const id of ['reject', ' reject ']) {
    const ambiguous = batch([{ ...eligible, id }, reject]);
    assert.equal(prepareRejectAll(ambiguous), null);
    assert.equal(parsePendingInterruptProjection(ambiguous), null);
  }
  pending.payload.interactions[1].interactionId = 'a';
  assert.equal(prepareRejectAll(pending), null);
  pending.payload.interactions.pop();
  assert.equal(prepareRejectAll(pending), null);
});

test('a rejected call and a response stay local until the entire form has answers', () => {
  const pendingInterrupt = batch([{ id: 'respond', label: 'Respond',
    input: { kind: 'text', key: 'message' } }]);
  pendingInterrupt.payload.interactions.push({ interactionId: 'c', schemaVersion: 3, view: { kind: 'plain', body: 'C' },
    options: [{ id: 'approve', label: 'Approve' }] });
  const first = prepareReviewDecision({ pendingInterrupt, responses: [], optionId: 'deny' });
  assert.ok(first.ok && !first.shouldSend);
  const second = prepareReviewDecision({ pendingInterrupt, responses: first.responses, optionId: 'respond', inputText: ' use staging ' });
  assert.ok(second.ok && !second.shouldSend);
  const last = prepareReviewDecision({ pendingInterrupt, responses: second.responses, optionId: 'approve' });
  assert.ok(last.ok && last.shouldSend);
  assert.deepEqual(last.responses, [
    { interactionId: 'a', selectedOptionId: 'deny' },
    { interactionId: 'b', selectedOptionId: 'respond', input: { message: 'use staging' } },
    { interactionId: 'c', selectedOptionId: 'approve' },
  ]);
  delete second.responses[1].input;
  assert.deepEqual(prepareReviewDecision({ pendingInterrupt, responses: second.responses, optionId: 'approve' }),
    { ok: false, reason: 'stale' });
});

test('public interrupt parser preserves human reviews and refuses legacy pauses and rejects internal review decisions/effects', () => {
  const pause = { interruptId: 'pause', payload: { kind: 'pause_task' } };
  assert.equal(parsePendingInterruptProjection(pause), null);
  const review = { interruptId: 'review', payload: { kind: 'human_review', interactions: [{
    interactionId: 'interaction', schemaVersion: 3,
    view: { kind: 'operation', summary: 'Summary', blocks: [{ kind: 'diff', format: 'unified', text: '+ change' }] },
    options: [{ id: 'allow', label: 'Allow' }],
  }] } };
  assert.deepEqual(parsePendingInterruptProjection(review), review);
  for (const extra of [{ decision: { type: 'approve' } }, { effects: [{ type: 'graph.authorize_tool_action' }] }]) {
    const unsafe = structuredClone(review);
    Object.assign(unsafe.payload.interactions[0]!.options[0]!, extra);
    assert.equal(parsePendingInterruptProjection(unsafe), null);
  }
  for (const invalid of [null, {}, { ...pause, checkpointId: 'copied' }, { interruptId: '', payload: pause.payload },
    { interruptId: 'i', payload: { kind: 'human_review', interactions: [] } },
    { interruptId: 'i', payload: { kind: 'unknown' } }]) {
    assert.equal(parsePendingInterruptProjection(invalid), null);
  }
});
