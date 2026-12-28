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

A Supervisor `delegate_capability` call returns a paired `ToolMessage`. Its
artifact records the actual execution snapshot and result. A non-empty delivery
has `returned` status and includes the task, text and scope; no new delivery
returns `missing_deliverable` with an error tool status. A rejected call has its
own record. Human review feedback stays with the corresponding Worker tool call.
The result is evidence for Supervisor, not an automatic acceptance decision.
See [execution records](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts),
[Capability execution](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts)
and the [state and handoff design](../../design/agent-runtime/run-scoped-supervisor-session.md).

The child keeps its own transcript. On delivery, Root publishes progress notes
with their matching tool results in the `evidence` lane. The paired main receipt
holds the delivery. Supervisor can [query it](context-injection-map.md#5-node-runsupervisor)
by `delivery.id` even after [compaction](context-injection-map.md#9-compaction)
has replaced its text in the model input with a summary.
