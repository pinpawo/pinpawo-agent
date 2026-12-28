import assert from 'node:assert/strict';
import test from 'node:test';
import { exactAuthorization } from '../../../autoReview/authorizationMatchers';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { ReviewResponseResolutionError } from '../review/reviewResponseResolver';
import {
  buildReviewCommand,
  readPendingInterrupt,
  UnknownInterruptPayloadError,
} from './readPendingInterrupt';
import { ReviewInterrupt } from './reviewInterrupt';

const review = {
  id: 'review-1',
  schemaVersion: 1 as const,
  view: { kind: 'plain' as const, body: 'Approve?' },
  options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' as const } }],
};

function snapshotWith(value: unknown, id = 'interrupt-1') {
  return { tasks: [{ interrupts: [{ id, value }] }] };
}

test('readPendingInterrupt decodes a single review interrupt with its id', () => {
  const pending = readPendingInterrupt(
    snapshotWith({ kind: 'review', review }),
  );

  assert.equal(pending?.interruptId, 'interrupt-1');
  assert.equal(pending?.payload.kind, 'human_review');
  assert.deepEqual(
    pending?.payload.kind === 'human_review' ? pending.payload.reviews : null,
    [review],
  );
});

test('readPendingInterrupt decodes a review batch as one interrupt carrying every review', () => {
  const second = { ...review, id: 'review-2' };
  const pending = readPendingInterrupt(snapshotWith({
    kind: 'review_batch',
    reviews: [{ kind: 'review', review }, { kind: 'review', review: second }],
  }));

  assert.equal(pending?.interruptId, 'interrupt-1');
  assert.deepEqual(
    pending?.payload.kind === 'human_review' ? pending.payload.reviews : null,
    [review, second],
  );
});

test('readPendingInterrupt rejects legacy pause checkpoints without changing their data', () => {
  const snapshot = snapshotWith({ kind: 'pause_task' }, 'old-pause');
  const original = structuredClone(snapshot);
  assert.throws(() => readPendingInterrupt(snapshot), UnknownInterruptPayloadError);
  assert.deepEqual(snapshot, original);
});

test('readPendingInterrupt reports nothing for a snapshot with no pending interrupt', () => {
  assert.equal(readPendingInterrupt({ tasks: [] }), null);
  assert.equal(readPendingInterrupt({ tasks: [{ interrupts: [] }] }), null);
  assert.equal(readPendingInterrupt(null), null);
});

test('readPendingInterrupt finds the interrupt a later task carries', () => {
  const pending = readPendingInterrupt({
    tasks: [
      { interrupts: [] },
      { interrupts: [{ id: 'interrupt-2', value: { kind: 'review', review } }] },
    ],
  });

  assert.equal(pending?.interruptId, 'interrupt-2');
});

test('readPendingInterrupt throws on a payload it cannot decode', () => {
  // Reporting "no interrupt" would let the Host admit new work against a
  // checkpoint that is waiting for a person.
  assert.throws(
    () => readPendingInterrupt(snapshotWith({ kind: 'from_a_newer_runtime' })),
    (error: unknown) => error instanceof UnknownInterruptPayloadError
      && error.interruptId === 'interrupt-1',
  );
});

test('readPendingInterrupt refuses an interrupt with no usable id', () => {
  assert.equal(
    readPendingInterrupt({ tasks: [{ interrupts: [{ value: { kind: 'review', review } }] }] }),
    null,
  );
});

// Both Workers deliberately use the same first tool-call and review IDs.
function worker(desk: string, ids: string[]) {
  const tool_calls = ids.map(id => ({ name: 'issue', id, args: { desk, id } }));
  return new ReviewInterrupt({
    reviews: tool_calls.map(toolCall => ({
      toolCall, toolName: toolCall.name, toolkitName: desk, input: toolCall.args,
      authorizationMatcher: exactAuthorization(toolCall.args),
      reviewPayload: {
        kind: 'review',
        pendingAction: { actionId: toolCall.id, toolName: toolCall.name, args: toolCall.args },
        review: buildReviewSpec({
          id: toolCall.id, view: { kind: 'plain', body: desk },
          options: [
            { id: 'once', label: 'Once', decision: { type: 'approve' } },
            { id: 'remember', label: 'Remember', decision: { type: 'approve' },
              effects: [{ type: 'graph.authorize_tool_action', scope: 'thread' }] },
            { id: 'no', label: 'No', decision: { type: 'reject' } },
            { id: 'note', label: 'New direction', decision: { type: 'respond', messageInputKey: 'message' },
              input: { kind: 'text', key: 'message' } },
          ],
        }),
      },
    })),
  });
}

function parallel() {
  const a = worker('North', ['shared', 'second']);
  const b = worker('East', ['shared']);
  const tasks = [a, b].map((entry, i) => ({ interrupts: [{ id: i ? 'b' : 'a', value: entry.interaction() }] }));
  const pending = readPendingInterrupt({ tasks })!;
  const decisions = pending.payload.reviews.map(r => ({ reviewId: r.id, selectedOptionId: 'once' }));
  const submit = (value: unknown) => buildReviewCommand(pending, { interruptId: pending.interruptId, value }).resume!;
  return { a, b, tasks, pending, decisions, submit };
}

test('a single interrupt preserves its native address and answer', () => {
  const pending = readPendingInterrupt(snapshotWith({ kind: 'review', review }))!;
  const value = { decisions: [{ reviewId: review.id, selectedOptionId: 'approve' }] };
  const resume = buildReviewCommand(pending, { interruptId: pending.interruptId, value }).resume!;
  assert.equal(resume['interrupt-1'], value);
});

test('Root recognizes the answered question even while its task still has an interrupt', () => {
  const interrupt = { id: 'native', value: { kind: 'review', review } };
  const task = { id: 'worker', interrupts: [interrupt] };
  const snapshot = { values: { runId: 'run', runReviewAnswers: [] as string[] }, tasks: [task] };
  const pending = readPendingInterrupt(snapshot)!;
  const submit = (selectedOptionId: string) => buildReviewCommand(pending, {
    interruptId: pending.interruptId, value: { decisions: [{ reviewId: review.id, selectedOptionId }] },
  });
  assert.throws(() => submit('unknown'), ReviewResponseResolutionError);
  assert.deepEqual(readPendingInterrupt(snapshot), pending);
  const command = submit('approve');
  assert.ok(Array.isArray(command.update));
  assert.equal(command.update.length, 1);
  const [[channel, writes]] = command.update;
  assert.equal(channel, 'runReviewAnswers');
  const values = { ...snapshot.values, runReviewAnswers: writes };
  assert.equal(readPendingInterrupt({ ...snapshot, values }), null);
  assert.ok(readPendingInterrupt({ ...snapshot, values: { ...values, runId: 'next' } }));
  assert.ok(readPendingInterrupt({ values, tasks: [{ ...task, id: 'sibling' }] }));
  const reissued = { ...interrupt, value: { ...interrupt.value, error: 'invalid_decision' } };
  const next = readPendingInterrupt({ values, tasks: [{ ...task, interrupts: [reissued] }] })!;
  assert.notEqual(next.interruptId, pending.interruptId);
  assert.throws(() => buildReviewCommand(next, {
    interruptId: pending.interruptId, value: command.resume!['native'],
  }), { code: 'stale_review' });
  const retry = buildReviewCommand(next, { interruptId: next.interruptId, value: command.resume!['native'] });
  assert.ok(Array.isArray(retry.update));
  assert.equal(retry.update.length, 2);
  assert.deepEqual(retry.update[0], command.update[0]);
  assert.notDeepEqual(retry.update[0], retry.update[1]);
});

test('successive failed authorization effects remain addressable on the same native task', () => {
  const entry = worker('East', ['call']).interaction();
  const runReviewAnswers: string[] = [];
  const offered = new Set<string>();
  for (const attempt of [1, 2, 3]) {
    const value = { ...entry, error: 'invalid_decision', attempt };
    const snapshot = { values: { runId: 'run', runReviewAnswers }, tasks: [
      { id: 'worker', interrupts: [{ id: 'native', value }] },
    ] };
    const pending = readPendingInterrupt(snapshot);
    assert.ok(pending);
    assert.equal(offered.has(pending.interruptId), false);
    offered.add(pending.interruptId);
    runReviewAnswers.push(pending.answerKeys!.at(-1)!);
    assert.equal(readPendingInterrupt(snapshot), null);
  }
});

test('one stable form keeps duplicate Worker IDs distinct and scopes authorization to its original action', async () => {
  const { tasks, pending, decisions, submit, a, b } = parallel();
  assert.equal(new Set(decisions.map(d => d.reviewId)).size, 3);
  assert.deepEqual(readPendingInterrupt({ tasks: [...tasks].reverse() }), pending);
  assert.deepEqual(readPendingInterrupt({ tasks: [{ interrupts: tasks.flatMap(t => t.interrupts) }] }), pending);
  decisions[2].selectedOptionId = 'remember';
  const resume = submit({ decisions });
  const north = await a.resume(resume.a);
  const east = await b.resume(resume.b);
  assert.deepEqual([...north.feedback, ...east.feedback], []);
  assert.deepEqual(north.authorizations, []);
  assert.deepEqual(east.authorizations.map(auth => auth.matcher), [exactAuthorization({ desk: 'East', id: 'shared' })]);
});

test('a rejection only affects the targeted call and preserves grants from other calls', async () => {
  for (const index of [0, 1, 2]) {
    const { a, b, decisions, submit } = parallel();
    decisions[0].selectedOptionId = 'remember';
    decisions[index].selectedOptionId = 'no';
    assert.throws(() => submit({ decisions: decisions.slice(0, 2) }), ReviewResponseResolutionError);
    const resume = submit({ decisions });
    const north = await a.resume(resume.a);
    const east = await b.resume(resume.b);
    assert.deepEqual(north.feedback.map(f => f.toolCall.id), index === 2 ? [] : [['shared', 'second'][index]]);
    assert.deepEqual(east.feedback.map(f => f.toolCall.id), index === 2 ? ['shared'] : []);
    assert.deepEqual([...north.feedback, ...east.feedback].map(f => f.source), ['human_reject']);
    assert.equal(north.authorizations.length, index === 0 ? 0 : 1);
    assert.deepEqual(east.authorizations, []);
  }
});

test('a direction reaches only the selected Worker and form cancellation is not a batch resume', async () => {
  const { a, b, decisions, submit } = parallel();
  const direction = { ...decisions[2], selectedOptionId: 'note', input: { message: 'Use the alternate desk.' } };
  const resume = submit({ decisions: [...decisions.slice(0, 2), direction] });
  assert.deepEqual((await a.resume(resume.a)).feedback, []);
  assert.deepEqual((await b.resume(resume.b)).feedback.map(f => f.source), ['human_respond']);
  assert.throws(() => submit({ action: 'stop' }), ReviewResponseResolutionError);
  assert.deepEqual(resume.b, { decisions: [{ ...direction, reviewId: 'shared' }] });
  assert.throws(() => submit({ action: 'cancel' }), ReviewResponseResolutionError);
});

test('stale actions and malformed forms fail before any branch can consume an approval', () => {
  const { tasks, pending, decisions, submit } = parallel();
  const changed = structuredClone(tasks);
  changed[1].interrupts[0].value.reviews[0].pendingAction!.args.desk = 'Elsewhere';
  for (const current of [null, readPendingInterrupt({ tasks: changed }), readPendingInterrupt({ tasks: tasks.slice(1) })]) {
    assert.throws(() => buildReviewCommand(current, { interruptId: pending.interruptId, value: { decisions } }),
      { code: 'stale_review' });
  }
  for (const value of [
    { decisions: decisions.slice(0, 2) }, { decisions: [...decisions].reverse() },
    { decisions: [decisions[0], decisions[0], decisions[2]] },
    { decisions: [{ ...decisions[0], selectedOptionId: 'unknown' }] },
    { decisions: [{ ...decisions[0], selectedOptionId: 'note' }] },
    { decisions: [{ ...decisions[0], selectedOptionId: 'no' }, decisions[1]] },
    { decisions: [{ ...decisions[0], selectedOptionId: 'note', input: { message: 'Different direction' } }, decisions[1]] },
    { decisions: [{ ...decisions[0], selectedOptionId: 'no', effects: [] }] },
    { action: 'cancel', decisions },
  ]) assert.throws(() => submit(value), ReviewResponseResolutionError);
  const unknown = { interrupts: [{ id: 'other', value: { kind: 'unknown' } }] };
  assert.throws(() => readPendingInterrupt({ tasks: [...tasks, unknown] }), UnknownInterruptPayloadError);
});
