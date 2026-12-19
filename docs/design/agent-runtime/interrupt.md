# Native human review interrupts

Current implementation draft.

Only human review is a resumable Runtime interrupt. The graph checkpoints a
`review` or `review_batch` payload; the Runtime decodes it as `human_review`,
and the Host projects `{ interruptId, payload: { kind: 'human_review', interactions } }`.
The public projection contains presentation and response choices, never internal
review decisions or authorization effects. `interrupt.resume` names the pending
form. Its ID identifies one native interrupt or the full set waiting together.
When several Workers wait, the Runtime orders their native addresses and
namespaces their review IDs so identical provider call IDs stay distinct.
Only the Runtime needs this mapping.

Approval resumes the reviewed tool action under its authorization rules.
A valid respond choice supplies new guidance to the reviewed child. Invalid
responses re-interrupt without executing tools or repeating auto-review.
Fresh chat input cannot bypass a pending review. The Host shows the current
form. A direct Root `invoke` or `stream` with a fresh turn fails before it
can replace the waiting tasks or a completed sibling's delivery.

The Host validates a submitted answer before admitting the resumed turn. TUI
closes the form on the Host's normal `run.started`; Studio HTTP returns
`202` at the same boundary. A refusal is a submission error. Once admitted,
the outcome is a conversation/Dispatch outcome, not a form result. Losing the
submitting connection does not stop an admitted review; an explicit Stop or
Host shutdown still can. A reconnect reads the latest Session snapshot.
If context loading or the initial state read fails, Host reports the failure
and allows the unsubmitted form to appear again. Once graph execution starts,
the Host keeps the accepted form closed even if execution fails. Neither case
automatically retries the answer.

## One submission per form

The [Runtime](../../../packages/pet-agent/src/agent/orchestrator/interrupt/readPendingInterrupt.ts)
validates the entire ordered form. All approvals resume the waiting Workers
in one LangGraph `Command` keyed by native interrupt ID. A rejection can end
the submission early. The rejecting Worker records the refusal, and the
other pending Workers receive cancellation. None of the pending actions run
or receive authorization, including earlier approvals on the form. A response
with new guidance is routed to its Worker and skips the other pending actions.
Previously completed work remains available.

On rejection, Root reports the skipped operations and any deliveries that
already exist, then ends the round. A later legitimate request can raise a new
form. Root matches completed tasks to paired receipts by run and task ID so a
settled sibling does not reappear on that form.

## Stopping a turn

When the user stops the active run, Host waits for its stream to exit.
Cancelling a pending form also stops the turn. Both use
[`endRun`](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)
without resuming any delegation. One graph state update incorporates completed
branch writes, clears the outstanding handoff and removes any unpaired
Supervisor delegation at the end of the history. No approval, tool result or
assistant answer is invented. The [Host handler](../../../services/host/src/agent/serverChatHandler.ts)
owns this operation and reports `run.interrupted` once. If Stop arrives after a
review is accepted but before execution begins, Host checks the form ID before
closing it. Once a run hands off to a waiting form, Host drops its running
request before refreshing the session summary. A late Stop for the old request
can re-announce that form. Only a response addressed to the form can cancel it.

A later message enters Entry as a new run. Supervisor can use the current
checklist and actual deliveries, change the work, or delegate again. The same
work item can retain its [private Worker history](../../../packages/pet-agent/src/subagent/continuation.ts)
within the existing scope. An external write that has no recorded receipt
can still be repeated. Disconnection or shutdown alone does not express a
user decision and may leave a genuine review pending.

If the process exits before cleanup, a fresh input can encounter unfinished
delegations. With no pending review, Root uses the same state update to commit
completed siblings before LangGraph replaces those tasks. A pending review
still blocks fresh input. [FileSaver tests](../../../tests/agent-evals/src/review-runtime/continuity.md)
also reproduce a crash after approval where an old review reappears on restart.
The Host does not automatically repeat that decision.

The Channel queue waits only for genuine pending human review. Review decline
settles as completed and releases the queue. Channel stores historical review
notifications separately from message context; the existing TUI approval surface
resumes human review. A TUI-origin restored run has no Channel publication scope.

Channel has not entered production. Old pause checkpoints and Channel bindings
are outside the compatibility scope; no migration or recovery API is provided.
Raw checkpoint interrupts are validated before graph reconstruction because
LangGraph can omit unknown nodes from its state view. Unknown or invalid review
payloads fail explicitly rather than being treated as idle. Session/protocol
parsers likewise reject unsupported projections. Stored data is not deleted or
rewritten.

See [review stops](../../../packages/pet-agent/src/agent/orchestrator/interrupt/reviewStop.ts),
[storage validation](../../../packages/pet-agent/src/runtime/validateCheckpointInterrupts.ts)
and [parallel returns](../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts).
The former pause design remains
historical in [delegation-pause-interaction.md](../tui/delegation-pause-interaction.md).
