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

A Supervisor `delegate_capability` call pairs with a main `ToolMessage` through
`tool_call_id`. For an executed delegation, Root assigns the receipt's
`ToolMessage.id` before rendering it and includes that ID as `message_id` in
the model-visible JSON. Parallel returns keep the same ID.

The [Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts) checks
only the last message added during this delegation. An AI message with nonblank
public text, no tool calls and no guard stop marker supplies the delivery.
If the delegation adds no message or its last message fails this check, the
result is `missing_deliverable`. Earlier replies remain in the Worker transcript.

The artifact records the execution snapshot and result. A `returned` result
contains one delivery with its task, text and scope. A `missing_deliverable`
result has error status and no delivery to look up. A call rejected before
execution has its own record. Human review feedback stays with the corresponding
Worker tool call. Supervisor decides whether the result satisfies the task.
See [execution records](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts),
[Capability execution](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts)
and the [state and handoff design](../../design/agent-runtime/run-scoped-supervisor-session.md).

The child keeps its own transcript. On delivery, Root publishes progress notes
with their matching tool results in the `evidence` lane. The paired main receipt
holds the delivery. Supervisor can [query it](context-injection-map.md#5-node-runsupervisor)
by the receipt's `message_id` even after [compaction](context-injection-map.md#9-compaction)
has replaced its text in the model input with a summary.
