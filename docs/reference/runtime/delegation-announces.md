# Delegation Result Delivery

<a id="delegation-announce-contract"></a>
<a id="identity-and-lifecycle"></a>
<a id="publish-before-acceptance"></a>
<a id="consumer-projection"></a>
<a id="compaction-timing"></a>
<a id="invariants"></a>

> **Current contract; retained path.** The earlier Announce payload and its
> identity/acceptance metadata were removed. The old path remains for links; the
> [previous Announce document](https://github.com/pinpawo/pinpawo-agent/blob/29f0bec9094a0be57ed48f03778ce2a7ccc6ac3d/docs/reference/runtime/delegation-announces.md)
> is historical.

Root pairs a Supervisor `delegate_capability` call only with the immediately
following main `ToolMessage` in the same run, checking its name and
`tool_call_id`. A later dispatch can reuse the call ID. Each parallel branch
derives its request's `message.id` from its `delegationId` so the ID stays
stable on resume and changes on a new dispatch. For an executed delegation,
Root assigns the receipt's `ToolMessage.id` before rendering it and includes
that ID as `message_id` in the model-visible JSON. Parallel returns keep
the same ID.

The receipt's [artifact](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)
records the execution snapshot and result. Supervisor decides whether the work
satisfies the task. Human review feedback stays with the corresponding Worker
tool call. A call rejected before execution has its own record.

| Execution result | Main receipt | Text delivery |
| --- | --- | --- |
| `returned` | `success` on natural return | Task, text and scope if the Worker supplied valid final text, otherwise `null` |
| `stopped` | `error` with the Worker's [guard reason](guards.md#stop-semantics) in `stopReason` | `null` |

The [Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts) checks
only the last message added during this delegation. An AI message with nonblank
public text, no tool calls and no guard stop marker supplies the delivery.
Missing or invalid final text never causes an earlier reply to become the delivery.

The child keeps its own transcript. When the execution settles, Root also
[publishes](../../../packages/pet-agent/src/agent/messages/evidence/records.ts)
selected native messages to the `evidence` lane. These include each note with
its complete batch of calls and tool results, followed by valid final AI text
if present. The messages keep their original IDs and tool pairings. Completed
batches remain available even if a later guard stops the Worker.

The [Supervisor view](context-injection-map.md#5-node-runsupervisor) reads
evidence from its selected runs in full. The original main receipt retains
its `delivery` for Entry and Worker history. Supervisor can look up deliveries
outside those runs by `message_id`, including after
[compaction](context-injection-map.md#9-compaction).

[Capability execution](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts)
collects new Toolkit file references in `deliverables` independently of text.
For each matching item on this run's adopted checklist,
[reply selection](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts)
uses only the last actual execution. A `returned` execution can supply files
even without final text. A `stopped` execution or a later review with no new
files supplies none. Selection never falls back to an earlier attempt.
