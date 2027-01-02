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

Root keeps main messages, Entry routing, accepted goals, Supervisor work and published Worker evidence in separate
[message lanes](../../../packages/pet-agent/src/agent/messages/query.ts). Capability
internal messages stay in the child graph; with a configured checkpointer, they
use its child namespace. Root receives the paired `delegate_capability` tool result
and [selected Worker messages](delegation-announces.md). A new delegation starts a fresh execution and
may inherit its own work item's private history. See
[execution records](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)
and the [state and handoff design](../../design/agent-runtime/run-scoped-supervisor-session.md).

### History selected for each role

[Agent Messages](../../../packages/pet-agent/src/agent/messages/index.ts) selects
records by lane and scope in canonical order. For model input,
[`modelContextMessages`](../../../packages/pet-agent/src/agent/messages/query.ts)
first skips originals marked `compaction: "summarized"`.
[Message views](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)
apply each role's replay rules to that selection.
Each view emits one `agent_message_selection` event per invocation, including
invocations with more than one model turn.

| Event location | Root history view |
| --- | --- |
| `entry_answer.history` | [Entry Answer](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) |
| `supervisor.entry` | [Supervisor before dispatch](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts) |
| `supervisor.boundary` | [Supervisor at a boundary](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts) |
| `capability.input_messages` | [Capability](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts) |

The [shared diagnostics](../../../packages/pet-agent/src/agent/messages/projection.ts)
report the Root history after role filtering, execution rendering and tool
protocol ordering. `selectedMessageIds` lists visible IDs in order. Each
`excluded` entry gives an ID and a reason. For a dispatch rendered as data,
`projected` links the excluded call to its visible result ID. The two ID
counts, selected and excluded, add up to `canonicalMessageCount` for the
history passed to the selector.
The event omits message bodies, temporary context, live tool-loop messages
and the Worker's private checkpoint. The executor still receives the complete
selected main history, including the pending dispatch used for ID reservations.
The [role input tests](../../../tests/agent-evals/src/agent-messages-context.test.ts)
compare the messages received by each scripted model with the Root records.
See the [observed differences](../../design/agent-runtime/run-scoped-supervisor-session.md#p1-行为基线)
for live events, replay, compaction and query handoff.

## 2. Graph shape

```text
prepare -> compactContext -> entryAnswer
  entryAnswer -> direct reply / end, or runSupervisor
  runSupervisor -> end, or capability -> delegationBoundary -> runSupervisor
  runSupervisor -> parallel -> capability (one Send per call) -> joinParallel -> delegationBoundary -> runSupervisor
```

Review decisions return to the Worker. Explicit Stop closes the turn. Native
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

Supervisor selects main, the current run's work lane, Worker evidence from selected runs
and that run's explicit goal, if any. The model sees the goal as read-only `entry_goal` context in its
original position. The model never receives Entry routing pairs. The [history view](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)
derives two sets of Root run IDs for each invocation. `controlRunIds` selects
Supervisor controls. `directReadRunIds` selects which retained dispatches stay
native and which runs supply Evidence in full. Main conversation and summaries
can remain visible outside this range. Both sets include the current run and
neither is saved on the checklist.

- At entry, up to four recent runs (`exampleRunIds`) can supply examples of paired, successful
  controls alongside the native dispatches they explain. With pending work,
  a successful `plan_request` adds a one-time instruction to review that work
  for the new plan. A bounded request can amend the same checklist. Earlier discovery, errors
  and private model text are excluded.
- At a [boundary](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts),
  only current-run controls are visible. When the current run's latest
  `entry_routing` message confirms `continue`, Supervisor reads evidence from
  the entire adopted checklist at handoff and after every Worker return in that run.
  The view checks [Root's original executions](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)
  against the [item IDs allocated by this queue](../../../packages/pet-agent/src/agent/workQueue/queue.ts).
  The prefix must match and the serial must fall in the allocated range.
  Executions for completed items, items cancelled later and intervening
  requests can all qualify their runs,
  even when the items have left the checklist or a summary covers the dispatches.
  The original dispatches covered by the summary stay out of model input.
- After a Worker returns on other routes, a past run qualifies only if a
  visible execution belongs to a pending or completed item on the current checklist.
- Other visible past dispatches are rendered as result data. Stored tool calls and
  receipts retain their original IDs and remain available to execution readers.

Both phases [select evidence](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEvidence.ts)
by the same `directReadRunIds` used for native dispatches, within the current thread
and capability catalog. This selection needs neither a delivery nor an item-by-item
match against the live checklist. The set always includes the current run.
Supervisor reads selected Worker notes, tool calls, paired results and final
text in full, in their original order. When the view includes the same
delegation's final text, the model-facing receipt omits the duplicate
`delivery` field. It also omits `delivery` when null.
The receipt keeps its status, `message_id` and
any `stopReason` or `deliverables`. The stored main receipt stays intact.
Worker reports are internal evidence, even when rendered as assistant messages.
Supervisor evaluates the work against the current request and includes each
requested part in the user-facing answer, including earlier results when requested.

Supervisor neither shortens selected evidence nor drops batches to fit the
shared input window. The combined output of several delegations can exceed
that window.

Supervisor reads the request from the main conversation, including any
retained summary and the latest user message. The temporary context contains
an optional hint, routing information and disclosed documents.
Each request ends with a temporary `HumanMessage` containing the latest
[visible items](../../../packages/pet-agent/src/agent/workQueue/queue.ts) with stable IDs,
even when the preceding `update_plan` receipt shows the same items.
Queue tools return the items without an extra goal. Supervisor
can select any pending ID. The original tool arguments stay intact.

For facts missing from this view, Supervisor can use
[`query_agent_messages`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts)
to search runs outside this phase's `directReadRunIds`. Even an exact `message_id`
cannot retrieve an execution inside that set. The tool is available only
when at least one historical delivery or note qualifies as a candidate.
The [reader](../../../packages/pet-agent/src/agent/messages/evidence/query.ts)
groups records by delegation and identifies the original work item.

- **Delivery** comes from the [paired main receipt](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts).
  Root exposes the receipt's `ToolMessage.id` as `message_id` in both the
  model-visible receipt and the query result. For runs outside the direct read
  range, the original task, text and deliverable references remain available
  after the item leaves the queue or the capability leaves the catalog.
  A delivery can have no notes.
- **Progress** comes from the Root `evidence` lane. The reader groups each
  [note](../../../packages/pet-agent/src/agent/messages/evidence/workerProgress.ts)
  with that turn's calls and complete batch of text results, including errors.
  The note's AI message ID identifies the record. A delegation can supply
  progress without a delivery. A standalone final response adds no progress record.
  A note may describe a plan. Calls without a note, provider reasoning, tool
  artifacts and attachment bodies are excluded. Progress queries require the
  same thread, a capability in the current catalog and a pending or completed
  item with the same work item ID and capability on the live queue. Editing
  the objective preserves access to the original note and tool results.
  The record retains the task as delegated.

If a capability leaves the catalog, its evidence is filtered out even for
selected runs. Those runs remain outside the query tool's scope. If the
summary also covers the main receipt, Supervisor may lack the original text.

Changes to the working directory or authorization generation do not filter
either source. Queries never replay calls, republish files or change acceptance.
Entry and Worker views exclude Root's `evidence` lane. The SDK result excludes
that lane and Supervisor working messages because query arguments can repeat private text.

Filters combine `kind` (`delivery` or `progress`), `capability`, `work_item_id`,
`run_id`, `delegation_id` and `message_id`. Each record has `period: "previous"`.
The newest delegation comes first, with original order within each delegation.
Pages default to 8 records and allow
up to 32. Pass `next_offset` as `offset` with the same filters for the next page.
A response allows up to 16,384 Unicode code points across delivery bodies.
If the next record would exceed that limit, the record cursor points to it.
Compact retains up to 1,024 UTF-16 code units per delivery or tool result,
including the truncation marker. With `detail: "full"`, deliveries over 16,384 Unicode code
points start with a 4,096-point page. Use `message_id` with `text_offset` to read
a page, or `text_search` to locate a case-sensitive literal in that delivery.
Continue from `next_text_offset` without the search term. A missing record is
inconclusive.

If the request would exceed the [input budget](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts),
Supervisor replaces historical query results with size warnings, oldest
first, preserving their call IDs. This step affects only query results.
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
stable message IDs. Root retains the original dispatches. The Worker and Entry
render each earlier run's paired result and status as `previous_execution` data.
Current-run pairs and the Worker's own tools keep their native protocol.
The [tool protocol middleware](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.ts)
still reserves call IDs from the selected main records when checking new calls.

The Root `capability` node executes each selected item directly. A single
handoff enters this node once. Parallel dispatch sends one `Send` per item to
the same node. The [Worker task](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWork.ts)
uses the work item, capability, thread, working directory and authorization
generation to select a child namespace. The [Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts)
prepares the messages, Toolkit fields and model-call budget once per
delegation. It starts the first delegation directly. For each later delegation,
`getState` supplies the previous checkpoint. The Worker forks from its ID with
`updateState(config, fresh, START)` and calls `invoke(null, branchConfig)`
with the new ID. Approval resumes use the same branch, preserving its
[Toolkit state](../../design/toolkits/execution-state.md),
model-call count and messages.

The Worker selects [private history](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)
from earlier branches of the same work item by capability lane. It skips
old gap notices, budget notices and guard stops. A successful summary
already replaces the records it covers in that branch.

`Overwrite` initializes `messages` with the rendered Root view, private
history and current briefing, bypassing the [message reducer](../../../packages/pet-agent/src/agent/messages/worker.ts).
The briefing carries the delegation ID but has no Worker lane. The reducer
tags new messages with the current lane, run and delegation. Replacements
retain the original ownership. Delivery and usage count only messages
belonging to this delegation.

The [Worker prompt](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts)
encourages a note alongside a key tool call. Notes are optional. The Worker
reports results and key evidence in its final text. The [Capability runner](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts)
reads the selected Toolkits' results when the Worker returns.

If private history would push the initial request to the handoff threshold,
the [Worker](../../../packages/pet-agent/src/subagent/workerHistory.ts) can
summarize it before starting the branch. The [summarizer](../../../packages/pet-agent/src/subagent/workerSummary.ts)
uses the Worker model without tools and processes oversized text in order.
`deferredWorkerHistory` keeps earlier briefings outside the model input until
a successful summary covers their records.

Originals remain in earlier snapshots. If summarization fails or history
cannot fit, `deferredWorkerHistory.retryFrom` records the source checkpoint ID.
The next delegation follows these IDs across consecutive failures to recover
the omitted records and combine them with later work. A summary or gap notice
precedes the briefing if it fits. An oversized gap notice stays outside the
model input solely to account for this delegation's summary usage.
Tool rounds and approval resumes never repeat history preparation.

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
Supervisor sees the latest user input, main conversation, pending items and
evidence from the adopted checklist's execution history.
The most recent side request stays in the history of its own turn.

[Role views](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts)
render these messages with the original ID and a current-run or previous-run
origin. The checklist, pending delegation and execution records carry their
own work data without copying the overall goal. Tools can read rendered goals
in `ToolRuntime.state.messages`. Goals stay out of public conversation and
the Worker's private evidence.

## 9. Compaction

Root keeps original main messages in order, including native delegation pairs.
It marks messages covered by the summary. Later model requests and compaction
skip those originals. Session projection can still read them. On `continue`,
the original executions still identify runs for direct evidence reading.
Delivery queries can read the original receipts from outside the selected runs.

Root evaluates the watermark before Entry and after delegation. The
[model view](../../../packages/pet-agent/src/agent/orchestrator/messageViews/retention.ts) keeps
recent main messages, the latest dispatch pair for this run and the pairs
that may supply reply attachments. Older receipts can enter the summary even
while the original work remains pending. When a current run ID is supplied,
retiring an execution from an older run also retires its Supervisor controls.
Manual compaction omits the run ID and can leave controls alongside a partial
example. Goal messages stay outside the summary and contribute to the Worker
input budget.

Automatic and [manual](../../../services/host/src/agent/agentGraphService.ts) compaction
give the model the current visible checklist, the previous summary and the
retiring main messages. The model writes a cumulative text summary and can
[select references](../../../packages/pet-agent/src/agent/orchestrator/compactionReferences.ts)
from the prior selection and deliveries entering the summary.
Each such delivery contributes at most 1,024 UTF-16 code units of preview,
with a shared budget of 16,384.
The Root `evidence` lane and private tool history stay out of the summary
request. Main compaction leaves published evidence in the checkpoint.

The model selects temporary labels for deliveries and files. The prompt encourages
a short, prioritized list with concise reasons. The runtime validates the choices,
deduplicates labels and resolves original IDs and file URIs. It saves valid references
in summary metadata without fixed limits on count, total size or purpose length.
Each summary replaces the prior selection. The shared model, Toolkit and SDK views omit reference metadata,
including after checkpoint reload. Supervisor receives references to runs
outside the current `directReadRunIds` in a
[separate read-only block](../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent.ts).
The runtime checks message IDs and file URIs against the main receipts.
A related item can differ from the source item.
A link neither republishes a file nor changes checklist status. A summary can
still omit details, and retained evidence continues to occupy checkpoint space.

A Worker requests a final handoff when it reaches its context or model-call
budget. Each new delegation gets its own execution context and call budget.
See [subagent budget middleware](../../../packages/pet-agent/src/subagent/budgetMiddleware.ts),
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
