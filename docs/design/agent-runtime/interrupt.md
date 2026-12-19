# Native human review interrupts

Current implementation draft.

Only human review is a resumable Runtime interrupt. The graph checkpoints a
`review` or `review_batch` payload; the Runtime decodes it as `human_review`,
and the Host projects `{ interruptId, payload: { kind: 'human_review', interactions } }`.
The public projection contains presentation and response choices, never internal
review decisions or authorization effects. `interrupt.resume` names the pending
interrupt and passes its explicit response to the original checkpoint.

Approval resumes the reviewed tool action under its authorization rules.
A valid respond choice supplies new guidance to the reviewed child. Invalid
responses re-interrupt without executing tools or repeating auto-review.
Fresh chat input cannot bypass a pending review.

The Host validates a submitted answer before admitting the resumed turn. TUI
closes the form on the Host's normal `run.started`; Studio HTTP returns
`202` at the same boundary. A refusal is a submission error. Once admitted,
the outcome is a conversation/Dispatch outcome, not a form result. Losing the
submitting connection does not stop an admitted review; an explicit Stop or
Host shutdown still can. A reconnect reads the latest Session snapshot. In a
running Host process the submitted interrupt is no longer actionable, even
if execution fails before LangGraph consumes the checkpoint. This does not
rewrite the checkpoint, automatically retry the answer, or promise recovery
across a Host restart.

Rejection or cancellation stops the reviewed action and ends the round after
any independent branches settle. Rejection retains its paired cancellation tool results, while
cancellation removes the unexecuted proposed action. A runtime-written final AI
message explains that the action was not executed. The child returns an ordinary
terminal result with its review decision. That child skips Capability finalize.
Other branches retain their own approval decisions and results. Each pending
interrupt can be addressed independently. The Host presents one at a time.
The Root graph matches tasks in the public LangGraph state snapshot to
paired receipts by run and task ID. It omits a stale interrupt from the
current view only when that task has a receipt. On return, Root reports the
declined operation and any other deliveries, then ends without another
Supervisor call. Goal, plan and prior completed evidence
remain factual. A later explicit ordinary input enters Entry, which may choose
continue and let Supervisor reassess the plan in a fresh run.

No task pause signal, paused result, pauseGate, interrupt input policy map, TUI
pause mode, empty-input resume, or held Capability execution remains. Ordinary
questions and iteration limits end normally. Aborting execution creates no
synthetic interrupt; an already-pending human review remains pending.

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
