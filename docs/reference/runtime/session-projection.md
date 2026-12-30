# Host session projection

> **Current authority for this topic.** This document is the canonical contract for
> the topic; the synthesized wiki page that used to summarize it was removed with
> `docs/wiki/`.
>
> **Audience:** client, transport, and local-host implementers. Start with
> [Core Concepts](../../concepts/core-concepts.md) for the distinction between checkpoints,
> sessions, and timelines.

`AgentSession` is a client-neutral, in-memory projection used by clients such as the local TUI. It is not a second durable conversation store.

The canonical implementation lives in the runtime-neutral
`@pinpawo/agent-session` workspace package. `services/host` produces and
serves the projection; clients such as the existing TUI consume it. Neither
transport nor UI implementation owns the domain model.

For a resident Pet, this package is the client projection/wire adapter over the
host-owned conversation surface. It is not the Pet's dispatch port and
does not connect the TUI to Studio. See
[Resident Pet Host ports](../../design/agent-runtime/resident-pet-host-ports.md).

## Domain model

The four terms below describe different things and must not be used interchangeably:

- **Checkpoint** is the durable authority. LangGraph owns durable conversation messages and pending continuation state in checkpoints.
- **Snapshot** is the Host's view of the latest graph state plus current runtime facts.
- **Timeline** is the ordered UI container used to present a session.
- **Timeline state** is the current mutable instance of that container. Runtime and control events may update it between checkpoint points.

The [Host graph service](../../../services/host/src/agent/agentGraphService.ts) uses
`graph.stream()` for live updates and `graph.getState()` for the selected thread's
latest state. The latter can include a completed branch's writes while a sibling
is paused. Session readers use this state without inspecting saver records.

## Lifecycle

```text
graph.getState() -> Host snapshot -> timeline
graph.stream()   -> Host events   -> incremental timeline updates
graph.getState() -> Host snapshot -> refreshed timeline
```

After a review pause or completion, a fresh snapshot preserves the public calls,
their outcomes, the current plan, pending review and any published reply with
its references. Live Worker progress and operations can disappear on refresh.

The [live adapter](../../../services/host/src/events/rootStreamEventAdapter.ts) and
[checkpoint reader](../../../services/host/src/conversation/transcriptProjection.ts) use
[one projection](../../../services/host/src/conversation/sessionMessages.ts) for Root messages.
It includes public main messages and non-synthetic `entry_routing` records. Entry may
return its full state, so the adapter first limits the write to the current run.
An internal `goal` after the routing receipt adds no timeline entry. The routing
call retains its arguments. Supervisor controls, private Worker history and the
`evidence` lane stay out of the transcript. After [model context compaction](context-injection-map.md#9-compaction),
the transcript still uses the original main messages and delegation pairs.
The plan and reply references have their own projections.

An assistant message carries `toolCalls` with `id`, `name`, `args` and `status`.
`message.tool_calls` publishes the message once. Both paths match each receipt
to an open call with the same run, lane and call ID in write order. A reused
call ID cannot overwrite an earlier settlement. The V5 `tool_call.settled`
event targets the original message ID and call ID, even when the review resumes
under a different request ID. An open call at run termination becomes
`interrupted` unless the run is awaiting review.

- A single delegation enters the conversation at handoff and can remain open during review.
- For parallel work, [Root](../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts)
  removes the temporary batch when it dispatches the branches. Each branch publishes
  its own request and receipt together when it writes them to Root. During review,
  the completed siblings remain visible alongside the pending review. Worker progress
  and tool operations continue to stream independently.
- Parallel returns can arrive in a different order from the checkpoint. The
  [projection tests](../../../tests/agent-evals/src/agent-session-projection.test.ts)
  compare call identities and outcomes before applying a fresh snapshot. The
  snapshot supplies the saved order.

V5 can carry multiple calls and review interactions. It has no durable link
from each parallel branch to the original batch or its review interaction.
While a branch is awaiting review its request may exist only in a graph task.
Clients cannot reconstruct a list of in-flight delegations from the plan,
the order of approvals or the run's current activity.

Startup, reconnect, resume, completion, and review-state refresh are reasons a client may apply a snapshot. They are not different kinds of snapshot and do not change what a snapshot means.

## Shape

A session owns one ordered timeline, zero or one active invocation, and zero or
one checkpoint-derived pending interrupt. Snapshot version 5 represents the
active invocation as exactly one of two projection facts:

- `running` carries one runtime `activity`: `thinking`, `using_tool`, or `streaming`;
- `interrupting` means an interruption command is pending for the owned run.

`pendingInterrupt` is a separate nullable field because a checkpoint wait is
not itself a running invocation. It may coexist with a new `activeRun` after a
response or Stop is submitted. The initiating client may
optimistically create the initial `running` / `thinking` view after its outbound
run command is accepted by the transport. The server also emits `run.started`;
this is idempotent for the initiator and opens the same run for other clients
observing the session. A Host-initiated turn uses the same event, so an already
connected TUI can observe activity that it did not originate without knowing
which Host composed the resident runtime.
Later activity changes come from server runtime events; elapsed-time presentation
such as busy-copy escalation remains in the render layer. The initiating client
may project `interrupting` only after its transport accepts `run.interrupt`;
this acknowledges the command locally, not that the agent has stopped. A server
event or snapshot remains authoritative for the next review, completion,
interruption, or error state.

`run.started.initiator` is transport-generic (`client` or `host`). It must not
carry Studio invocation identity, Plugin metadata, checkpoint coordinates, or a
thread selector. `run.interrupted` closes a run that has no message, review, or
error terminal boundary. Both are transient projection events; checkpoint state
remains the durable authority.

The [snapshot parser](../../../packages/agent-session/src/parser.ts) accepts only
the current `AgentSessionSnapshot` version (V5).

## Shared package and transport boundary

`AgentSessionSnapshot` is a versioned wrapper around the canonical
`AgentSession` projection. `createAgentSessionSnapshot` creates that value, and
the shared parser validates untrusted JSON at an input boundary. The shared
package does not maintain a second `Wire` object graph or a general-purpose JSON
serializer.

Disclosure policy belongs to the endpoint that knows its trust boundary. The
current Host wire sends the message payload unchanged and does not apply local
path redaction. An adapter exposing a remote surface must establish its own
disclosure policy. See [Host protocol](../../../services/host/src/wire/protocol.ts).

Runtime/checkpoint-to-snapshot materialization remains a host adapter.
WebSocket, stdio, HTTP, future API routes, authentication, persistence and
pagination remain outside the shared package. Remote APIs adapt the shared
snapshot contract instead of defining a third session model.

Partial approval decisions and the one-shot `resolution-sent` phase are
client-local interaction state and are not part of the shared snapshot.
`PendingInterrupt` contains the checkpoint-derived `interruptId` and a typed
payload. A human-review payload contains ordered public interactions; it does
not contain command progress or runtime decisions/effects.
`PendingInterrupt` never carries a `requestId`. After the client submits a
response or Stop, an `interrupt.resume.accepted` reduction creates a new
`activeRun` with the command's required `requestId`; the pending interrupt stays
unchanged until server-observed progress clears or replaces it. This models two
facts directly instead of making invocation ownership optional on a wait.

Root checkpoints store work items in `workQueue.items` and identify the owning
run with `workQueueRunId`. A new request can see an earlier run's pending work
before adopting it. Completed Capability results live in Root ToolMessages.
The session projects `currentPlan` from the committed Root state. Pending
items alone do not create an active run or interrupt.

A single form covers all actions awaiting review together. Review schema
version 3 requires unique option IDs without surrounding whitespace. Clients
submit all decisions together in order. Reject and Respond each skip only the selected call.
Other approvals remain effective. A client can offer **Reject All** when
each interaction has one unambiguous option marked `rejectAll: true`. Replace
all draft choices with those options and submit the ordinary decisions.

While waiting, use `interrupt.resume` with the current `interruptId` and
`value: { action: 'stop' }`. During execution use `run.interrupt` with the
active request ID. Both end the turn with `run.interrupted`. Host can publish
`plan.updated` first to clear the in-flight handoff. Completed deliveries and
the current checklist survive. A later ordinary message enters Entry as a
fresh run. A pending human review requires an explicit response or Stop. Losing the connection alone
can leave the review waiting. No client-side paused mode or empty-input resume
is required.

Live TUI actions carry `AgentSessionMessageInput` directly. The TUI no
longer defines a separate `MessageCell` model. Message `createdAt` / `updatedAt`
values use ISO timestamps in state, and terminal-local time formatting happens
only while rendering.

Direct domain-only mutations use canonical `AgentSessionInput` variants as
TUI actions. Separate TUI action vocabulary remains for TUI-only state and where
a domain intent also changes composer, review-draft, ownership, or status-copy
state.

The TUI routes composer submissions to the focused host conversation.
It has no `studio` composer target and sends no Studio dispatch messages.
Selecting or restoring a conversation is an Agent Session concern; Studio Pet
selection and Studio dispatch remain separate control-plane operations.

The TUI intentionally retains `sessions + focusedSessionId`. Switchable/resumable
sessions are already a product capability, and session-keyed state keeps late or
background runtime events scoped to their owning session instead of allowing
them to mutate the focused session. The current terminal UI still renders one
focused session over one local connection; retaining the map does not imply
multiple visible panes or a second durable store. Background session events may
update their session projection but must not replace focused-session notices or
interaction state.

Timeline entries do not carry a required checkpoint/live/local-input provenance
field. That field had no production consumer, and the path by which an entry was
observed is not part of its canonical identity. A future debug/export feature
that needs provenance must define and consume its own explicit diagnostic
contract instead of making every timeline entry carry write-only metadata.

The TUI resolves one `TuiInteractionOwner` for each render from current
interaction state. Input routing and visible overlay selection both consume that
same owner. Their priority order lives only in `resolveTuiInteractionOwner`;
routers and render models must not infer a second owner from open-state flags.

TUI transport connection state contains only connection status and optional
transport detail. Current run and review activity is derived from the focused
session. Presentation copy that cannot be derived, such as a recovered error or
completed interrupt notice, lives in the focused TUI's separate `statusNotice`
field and must not be written into connection state or updated by background
session events.

## Local snapshot transport

When a stored delegation has an incompatible structure, the Host returns
`session.error` with code `session_incompatible` for snapshot and resume requests.
`session.list` keeps that session's saved summary with `incompatible: true`.
Reading the list leaves the active selection unchanged.

On startup, reconnect, or explicit resume, the TUI responds to this code
with one `session.new` request. After the Host confirms the switch, the TUI
shows a local notice and accepts input. The previous checkpoint remains intact.
Background reads and manual refreshes never create sessions.

- `/snapshot` returns the current versioned snapshot for the active session.
- `/sessions/resume` switches the active thread and returns its current versioned snapshot.
- There is no `/history` restore endpoint or message-only fallback.
- The server derives messages, the current plan and pending review from the same `graph.getState()` result before building the snapshot.
- The snapshot contains current runtime facts, including the serving Host's `hostVersion`; the client validates them at this boundary and does not compose them from a second `/runtime` request.

## Shared reduction

`reduceSession(session, input, { observedAt })` is the deterministic,
client-neutral transition boundary for accepted user input, server-observed
runtime events, interrupt state, and terminal run state. Accepting a review
resolution starts a new active invocation in the shared projection but does not
mutate the checkpoint-derived `pendingInterrupt`; subsequent server events or a
snapshot clear or replace that wait. Callers supply observation time
explicitly; the reducer does not read clocks, sockets, files, or UI state.

`applySessionSnapshot(session, snapshot, options)` replaces the ordered timeline,
active run, and pending interrupt with the materialized snapshot value. Its
options describe application policy, such as whether omitted token usage should
retain a process-local observation; they do not classify the snapshot.

Token usage keeps two scopes explicit in the projection: `tokenUsage` is the
latest provider-reported run snapshot, while `sessionTokenUsage` accumulates
the runs observed by the current process for that session. Starting another
run clears only `tokenUsage`; clearing the session clears both. Snapshot
materialization reconstructs `sessionTokenUsage` from provider usage metadata
stored on the session's checkpoint messages, so reconnect and resume can restore
the cumulative value. When a provider or historical checkpoint has no usage
metadata, the field remains absent until a completed run reports usage.
`sessionTokenUsage.latestInputTokens` retains the latest provider prompt
footprint for the main conversation separately from cumulative input/output
totals, which still include every provider call in the session. Runtime
projection supplies `contextCompactionWatermarkTokens`, after generation and
reasoning reserves have been excluded. The TUI uses those two values to show
the observed room before automatic context compaction rather than overstating
the full provider context window.

The TUI reducer adapts TUI actions and presentation text into these inputs.
Composer history, focus, connection copy, partial review drafts, the one-shot
review-resolution send marker, and viewport state remain TUI-owned and are
not part of the shared projection. After a review resolution is sent and before
the next server fact arrives, the new `activeRun` owns further `run.interrupt`
commands while that marker keeps the approval UI one-shot. There is no
cancellable review-submission lifecycle. The marker is cleared when
server-observed state diverges from that pending interrupt. A user-triggered run
interrupt does not add a separate client-side pending domain state.

The Chat server reloads the implicit active thread checkpoint for every human
review response or Stop. A thread-local invocation coordinator serializes
competing calls, and the latest checkpoint decides whether the command still
matches. The Host remembers an admitted form while running and suppresses
duplicate submissions. Invocation coordination is transport control state and
is never projected into `AgentSession` or a snapshot.

## Invocation ownership and interruption

The server coordinates invocations by graph thread through the end of the
root stream and any required settlement.

- registering a replacement immediately aborts the preceding invocation;
- the replacement does not load context, project its user message, or call the
  graph until the predecessor has actually settled;
- a request superseded while queued never enters the graph;
- different threads remain independent and may execute concurrently, even when
  they share one WebSocket or stdio transport.

`ThreadInvocationCoordinator` owns this ordering rule.
`InflightRequestController` owns request-scoped abort controllers, operation
terminalization, and exact `requestId` interrupt routing for a transport. It
may therefore track multiple requests on one connection, but it does not decide
when another graph invocation may begin.

Abort is a signal, not a terminal fact. Neither server nor TUI releases a run
after an elapsed timeout. The invocation owner emits `interrupted` and clears
the inflight request only when execution returns or throws; disconnect only
signals all affected requests. After ten seconds, the TUI may append a local
"still stopping" notice while keeping input locked; that notice is presentation
only and does not terminalize or release the run. Once a replacement owns the
thread, callbacks from the predecessor cannot project or forward late runtime
events.

This lifecycle is intentionally separate from checkpoint semantics. LangGraph
continues to own checkpoint persistence and interrupted continuation state;
the local coordinator neither inspects checkpoint generations nor uses a
checkpoint as a lock.

<a id="hosted-chat-adapter"></a>

## Transport scope

The former hosted app relay and its path-redaction adapter have been removed;
the shared session projection does not define a remote disclosure policy. The
Host's current session ports and transports are described in
[Resident Pet Host ports](../../design/agent-runtime/resident-pet-host-ports.md)
and the [Studio session API](../../reference/api/studio.md#exact-pet-session-observation-and-review).

UI state, composer focus, viewport state, sockets, filesystem handles, and partial review drafts are outside this contract.
