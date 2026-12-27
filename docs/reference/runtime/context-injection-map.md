# Context Injection Map

> **Status: current implementation guide.** This page maps where the runtime
> assembles model context. For exact schemas and behavior, follow the source
> links. The [earlier context map](https://github.com/pinpawo/pinpawo-agent/blob/29f0bec9094a0be57ed48f03778ce2a7ccc6ac3d/docs/reference/runtime/context-injection-map.md)
> describes the retired Announce and active-delegation design; it is historical.

Read this before changing what a node sends to its model. Prompt text lives in
[`prompts/templates/`](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/).
The [Root, Supervisor and Capability design](../../design/agent-runtime/run-scoped-supervisor-session.md)
explains the current state and handoff; it remains a working design under review.

## 1. The two axes

When reviewing model context, distinguish both **lifetime** (what is stable for a
run and what is rebuilt per invocation) and **authority** (instructions, task
boundary, facts, or conversation history). Tool results and summaries are data;
they are not new user instructions. The model-facing format is assembled at the
relevant call site, so source and tests establish the current details.

### Canonical message ownership

Root keeps main messages, Entry routing, accepted goals, Supervisor work and published Worker progress in separate
[message lanes](../../../packages/pet-agent/src/agent/messages/query.ts). Capability
internal messages stay in the child graph; with a configured checkpointer, they
use its child namespace. Root receives the paired `delegate_capability` tool result
and any published progress. A new delegation starts a fresh execution and
may inherit its own work item's private history. See
[execution records](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)
and the [state and handoff design](../../design/agent-runtime/run-scoped-supervisor-session.md).

### History selected for each role

[Message views](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)
use `queryAgentMessages` for ownership and apply the role's replay rules.
Each view emits one `agent_message_selection` event per invocation, including
invocations with more than one model turn.

| Event location | Root history view |
| --- | --- |
| `entry_answer.history` | [Entry Answer](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) |
| `supervisor.entry` | [Supervisor before dispatch](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts) |
| `supervisor.boundary` | [Supervisor at a boundary](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts) |
| `capability.input_messages` | [Capability](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts) |

The [shared diagnostics](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts)
report the Root history after role filtering, execution rendering and tool
protocol ordering. `selectedMessageIds` lists visible IDs in order. Each
`excluded` entry gives an ID and a reason. For a dispatch rendered as data,
`projected` links the excluded call to its visible result ID. The two ID
counts, selected and excluded, add up to `canonicalMessageCount`.
The event omits message bodies, temporary context, live tool-loop messages
and the Worker's private checkpoint. The executor still receives the complete
selected main history, including the pending dispatch used for ID reservations.

## 2. Graph shape

```text
prepare -> compactContext -> entryAnswer
  entryAnswer -> direct reply / end, or runSupervisor
  runSupervisor -> end, or capability -> delegationBoundary -> runSupervisor
  runSupervisor -> parallel -> capability (one Send per call) -> joinParallel -> delegationBoundary -> runSupervisor
```

A rejected or cancelled review can terminate after Capability execution. Native
review resume follows its checkpoint rather than starting a fresh Entry run.
See the [graph](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)
and [parallel dispatch and settlement](../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts).
All Workers in a batch inherit the same pre-dispatch history. Each returns
its own request and receipt with the original call ID. Completed checkpoint
writes remain visible on the next turn even if another Worker was interrupted.

## 3. Shared building blocks

Entry and Supervisor start with their role instructions, then Host sections
(including PET.md when present) and the optional workdir.
The [Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts)
labels each section with its ID. Host sections and workdir come first, followed
by each selected Toolkit's instructions, the Capability body and finally
[Worker instructions](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts).
The latter define scope and the evidence required in the reply. Tool descriptions
and parameter schemas travel with the model's tools. History sizing uses the
same section layout as model calls. Resume uses freshly supplied context. See
[system prompt composition](../../../packages/pet-agent/src/prompts/systemPrompt.ts),
[Capability execution](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts),
and [workdir context](workdir.md).

## 4. Node: entryAnswer

On fresh input, [prepare](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts)
keeps only pending work with its original IDs and the next available serial.
If nothing remains it clears the checklist and its ID prefix before Entry
reads the snapshot. Past deliveries remain available
through the conversation or its summary.

Entry selects main and its own routing messages from this run. It sees the
current checklist without a goal field. Prior routes and goal messages stay hidden. A failed bound route followed
by a direct answer retains the call and error in `entry_routing`. Only the
user request and answer enter main. A successful retry publishes only the
successful routing pair. Unbound-tool feedback stays local to the retry.
Historical delegations appear
as [result data](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts)
without native dispatch calls or briefings. Current correction feedback
retains its native call and response. Entry also sees a projection of the saved
Supervisor plan. It can reply directly, hand off a bounded request through
`delegate_once`, route a new goal through `plan_request`, or choose
`continue` for an unfinished plan. When validated external system sections are
present, it also receives a Capability routing manifest. These are invocation
projections, not a second conversation store. See
[Entry implementation](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts).

## 5. Node: runSupervisor

Supervisor selects main, the current run's work lane and that run's explicit
goal, if any. The model sees the goal as read-only `entry_goal` context in its
original position. The model never receives Entry routing pairs. The [history view](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)
depends on the phase.

- At entry, up to four recent runs can supply examples of paired, successful
  controls alongside the native dispatches they explain. With pending work,
  a successful `plan_request` adds a one-time instruction to review that work
  for the new plan. A bounded request can amend the same checklist. Earlier discovery, errors
  and private model text are excluded.
- At a boundary, only current-run controls are visible. Current submissions
  and returns stay together. When continuing a plan, native evidence from
  runs that executed adopted items stays available for progress and review.
- Other past dispatches are rendered as result data. Stored tool calls and
  receipts retain their original IDs and remain available to execution readers.

Supervisor reads the request from the main conversation, including any
retained summary and the latest user message. The temporary context contains
an optional hint, routing information and disclosed documents.
Each request includes the latest [visible items](../../../packages/pet-agent/src/agent/workQueue/queue.ts)
with stable IDs. Queue tools return the items without an extra goal. Supervisor
can select any pending ID. The original tool arguments stay intact.

On delivery, [Worker progress](../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerProgress.ts)
is published to the private Root `evidence` lane. Each `worker_progress` entry
contains a Worker's text, the calls made in that same turn and their complete
batch of text results, including errors. A note may describe a planned action.
Calls without a note, including final calls, do not appear. The projection
excludes provider reasoning, tool artifacts and attachments. It never replays
a tool call. Each resume checks the working directory and authorization
generation against the original delegation. A note and all its receipts must
belong to that owner at write time. Returning to the original scope cannot
make a mixed batch eligible. Delivery and private Worker history are unaffected.
The SDK reply and ordinary model views exclude the lane.

Supervisor can use [`query_agent_messages`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts)
when matching records exist. The tool checks the thread, work directory,
authorization generation, allowed capabilities and current queue item
(including objective) at lookup. Results are grouped by delegation. Pass
`delegation_id` to select one group. Both views retain arguments and call IDs.
Compact returns up to 1,024 characters of each result plus a truncation marker.
Use `detail: "full"` for complete text. A missing record is inconclusive.

When a configured input budget would be exceeded, the model projection
replaces older query results first with a size warning and the same call ID.
Supervisor history keeps only a short query receipt. Published records survive
main compaction and checkpoint reload. Tool arguments and text can contain
sensitive data in Root state and traces.

Run context and progress are invocation-only. See
the [Supervisor agent](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts),
[control middleware](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)
and [execution records](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts).

## 6. Node: capability (subagent execution)

For each delegated call, the executor assembles a task briefing, selected Toolkit
instructions and Capability instructions. It exposes only the tools in the
compiled Capability and forwards the parent runtime context and cancellation.
The model sees all retained goals in conversation order. Each appears once
as read-only `run_user_request` context marked with its origin. The task briefing
contains only the current task and briefing. The selected history must have
stable message IDs. The Worker and Entry
share the same rendering of earlier runs' dispatches. The model sees each
paired result and its status as `previous_execution` data. Current-run pairs
and the Worker's own tools keep their native protocol. The
[continuation middleware](../../../packages/pet-agent/src/subagent/continuation.ts)
uses the same order for budget checks and the initial model input. After the
rendered main history and goals come any eligible private messages from the same work
item's checkpoint, then the current briefing once. New tool exchanges follow
the briefing. Private messages stay in the child.
The [Worker view](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)
uses `workerHistory(lane)` only inside the isolated work-item checkpoint and
`delegation(scope)` for new messages. Replies, tool exchanges and attachments
retain their original lane, run and delegation. On fresh delegation,
the [private summary](../../../packages/pet-agent/src/subagent/workerSummary.ts)
can replace the model-visible prefix when the composed request would reach
the handoff threshold or private tool IDs conflict with Root. The summarizer sees
the previous summary, matching earlier briefs and new private records. It uses
the Worker model without tools and processes oversized text in order.
The child retains original records. A failed cut leaves them available for
the next delegation. No summary is scheduled at delivery or on approval resume.
The invocation's input ID
snapshot separates inherited records from new writes across approval pauses.
Toolkit state, ID checks
and checkpoint storage retain the native input. The briefing metadata and
execution scope carry the current delegation ID. Historical deliveries appear
in the results without a separate directory in the system prompt. See the
[Capability runner](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts)
and [subagent construction](../../../packages/pet-agent/src/subagent/createSubagent.ts).

## 7. Current node: answer

The current Root graph has no separate `answer` node. Entry and Supervisor can
produce a natural response through their respective paths; the graph routes a
normal Supervisor return to `END`. See the [graph](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)
and [Supervisor node](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts).
This retained heading supports earlier links; it does not prescribe a future node.

## 8. User input and Entry goals

The user message stays in main. After a successful handoff, Entry places a
synthetic message on the `goal` lane after the route receipt. Its text comes
from `plan_request.goal`, `delegate_once.objective` or an explicit
`continue.goal`. If the trimmed argument matches the user message, Entry
preserves the original formatting. Direct answers, failed routes and
`continue({})` leave the goal history unchanged. On an implicit continuation,
Supervisor relies on the latest user input, main conversation and pending items.
The most recent side request stays in the history of its own turn.

[Role views](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts)
render these messages with the original ID and a current-run or previous-run
origin. The checklist, pending delegation and execution records carry their
own work data without copying the overall goal. Goal messages stay out of
public conversation, Toolkit history and the Worker's private evidence.

## 9. Compaction

Root evaluates the watermark on a fresh run before Entry. The
[retention rules](../../../packages/pet-agent/src/agent/orchestrator/messageViews/retention.ts) keep
recent main messages, the latest dispatch pair for the current run, and
pairs that may supply files for this run's reply. Results from previous runs
can enter the summary even while an item remains pending. The summarizer is
asked to carry forward applicable constraints, outstanding decisions and exact
results needed to avoid repeating work. A summary can still omit details.
If a historical execution leaves main, the whole run's private Supervisor
example is retired. Private lanes never enter the summary. Entry routing
can remain available for audit after its request has been summarized.
Goal messages also remain available outside the summary. Their cumulative
size contributes to the Worker model's input budget.
Capability execution keeps its private transcript
and requests a final handoff when its context or model-call budget is reached;
the transcript remains in its checkpoint. Every new delegation has its own
execution context and call budget. See [subagent budget middleware](../../../packages/pet-agent/src/subagent/budgetMiddleware.ts),
[prepare and compaction](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts)
and [compaction implementation](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.ts).

## 10. Checklist for adding context

1. Identify the receiving model call and the source, lifetime and authority of
   each section.
2. Keep user or tool data distinct from instructions, and avoid persisting
   invocation-only projections as new canonical messages.
3. Check resume, cancellation and compaction behavior when changing context that
   must survive those boundaries.
4. Validate observable behavior and protocol boundaries with relevant tests;
   follow [repository testing guidance](../../../AGENTS.md#testing).
