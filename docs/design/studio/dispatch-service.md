# Resident Dispatch controls

Studio exposes `resident.dispatch` through [its resident adapter](../../../packages/studio/src/dispatch/studioPetHost.ts). [Studio queue policy](../../../packages/studio/src/dispatch/dispatchQueue.ts) maps IDs, Session and scope to opaque work tokens. The [Host coordinator](../../../services/host/src/host/residentPetCoordinator.ts) holds the only work queue and execution slot. It handles readiness, selection, stop fencing and atomic replacement without interpreting the tokens. Independent Host and TUI sessions have no Dispatch port.

- `dispatch({ kind: 'work', ... })` appends ordinary work. For [an explicit request to work on something first](pet-head-stop-then-work.md), Studio uses the in-process `delivery: 'priority'` mode. Admission atomically replaces all pending Studio work for this Pet across Sessions and scopes, including earlier priorities. Each displaced input emits one `superseded` event and never runs. A stale, refused or cancelled request that fails admission leaves pending inputs intact.
- `dispatch({ kind: 'stop', ... })` targets the exact observed execution, including a running review answer. An accepted stop clears this Pet’s pending Studio inputs. Studio submits any replacement only after Host confirms the interrupted outcome.
- `dispatch({ kind: 'review', ... })` admits an answer to an owned pause through the native review gate.
- `stop(target)` requests cancellation of the exact active selection from the queue snapshot. The caller passes only its dispatch ID. The Studio adapter rejects ID reuse for the lifetime of the resident, even after settlement or supersession. Studio already assigns a fresh UUID and handles retries with its own idempotency key. Dispatch controls do not carry across a resident restart. A selected but unstarted entry does not open an Agent request. An executing entry uses the existing request cancellation. A positive acknowledgement is not completion. The coordinator fences that resident’s queue before signalling cancellation, then retains the slot through Agent settlement and the settled-state read. Writers wait on that barrier without becoming queued work or publishing a lifecycle event. After release, admission uses the live queue as usual. A cancelled or timed-out writer never enters the queue. Observations stay available. If the stopped turn’s checkpoint cannot be read, the queue stays fenced and refresh retries that same checkpoint. A failure to save Dispatch attribution after a confirmed graph outcome reports failure without retrying the graph read. A replacement on the same thread cannot enter before cancellation settlement completes. If writers are already waiting when confirmation fails, they share one automatic retry without resetting their deadlines. The selected TUI Session cannot confirm settlement on its behalf. A native review discovered on that retry stays bound to the stopped dispatch. An execution resumed through the Session's review entry point is controlled through the existing Session path, not this queue control.
- `supersede(request, options)` requires an existing, explicitly addressed Session and scope; it does not create a Session. It validates every named pending ID against the live queue, removes those pending entries from scheduling, emits an observable `superseded` lifecycle, and admits the replacement at the tail. If any ID is stale, ambiguous or out of scope, neither queue change is applied. Other entries retain their ordering; this is not a priority change. If supplied, an exact stop target in the same Session and scope is handled separately after admission; its receipt (`requested`, `not_active`, or `not_requested`) does not change whether replacement work was admitted.

Pending inputs describe what could run next. Supersession preserves Channel history and creates no backlog to replay. Priority leaves the running request, native Host operations and other Pets untouched.

The coordinator selects the first ready item in queue order. Even priority work waits for its Session’s review while other ready work can proceed. After an asynchronous readiness check, Host verifies the candidate is still pending before claiming the slot. Ordinary appends do not invalidate a readiness check. Queue state and lifecycle events remain in memory.

### Review answers

The Console, native Studio App and CLI send a structured [review Dispatch](../../reference/api/studio.md#exact-pet-session-observation-and-review).
Studio routes the live Pet to its resident Dispatch port. The port asks Host to
require an observer during native admission. After validating the current
LangGraph interrupt and decisions, Host reads the exact Session's current
opaque continuation under the same gate. Studio must attribute the answer to
the Dispatch that paused on that interrupt. Missing or invalid ownership
refuses the answer before native acceptance, with no fallback to Chat.

The gate stays held through settlement. Review answers bypass the work queue
and concurrent answers are refused. Session and model listings remain reads.
The TUI uses native `interrupt.resume` on its active Session. It can still
answer independent reviews. Its `run.interrupt` targets a running request ID.
Studio's in-process `delivery: 'interrupt'` admits replacement input and has
different semantics from stopping a run. Neither operation is a public
Studio HTTP action.

An answer to an interrupt left by a dispatched turn gets its own Dispatch ID and references the dispatch that left that interrupt. If resume fails and the same interrupt is still pending, the answer dispatch reports failure without taking ownership of the original interrupt. A successful continuation that suspends on a new interrupt leaves a new waiting Dispatch. A Session status is only as current as the Session read; the answer's outcome does not substitute for it.

### Execution and Dispatch observation

The Studio resident port has one submission method, `dispatch(command)`. Its
`work` command uses normal queue admission. Its `review` command checks the
exact Session and prior Dispatch at native review admission; it does not join
the work queue or start a new run. The Host Session's native review interface
remains separate and does not take a Studio command.

The Host Session handler validates the current interrupt and decision before calling the optional review hook. Host owns admission, execution, cancellation and settlement through the [same turn pipeline](../../../services/host/src/host/residentWork.ts). HTTP 202 acknowledges acceptance, not successful resume. [Studio attribution](../../../packages/studio/src/dispatch/dispatchContinuation.ts) gives a matching answer D2 its own ID and links it to D1. A second pause links the next answer to D2, not D1. Studio observes the Host outcome, not checkpoint contents or reconstructed Session events. A native review with no matching attribution produces no Dispatch. The Studio execution view projects lifecycle events and the gate's current selection; it never schedules another executor.

### Source attribution boundary

Studio interprets a Channel origin and supplies the original message ID at the
in-process Dispatch boundary. This ID is for attribution across review answers,
not an approval input. Studio verifies it matches the origin and validates the saved scope and invocation context on resume. The Host Session registry persists an opaque continuation record, never an approval decision. The public Studio wire request cannot set the message ID. Direct Studio dispatch has no Channel delivery even when it reuses a bound Session. Channel delivery follows the original scope. The generic TUI uses the same Session messages with or without Studio.

### Upgrade note

Release the Agent Studio service, CLI, Console and native Studio App together.
No compatibility route or migration of older suspended approvals is provided.
Keep existing Session files.
