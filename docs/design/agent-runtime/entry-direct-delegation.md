# Entry direct delegation

Status: draft.

Entry can answer now, start a managed plan (`plan_request`), adopt an unfinished
plan (`continue`), or request one self-contained Capability execution
(`delegate_once`). Capability questions can be answered from the catalog.
Requesting current evidence or an action is a separate intent.

Entry passes the Capability name, objective and briefing to Supervisor.
Supervisor prepares one temporary plan item without replacing the saved plan;
for regular work it selects the current item from that plan. The same
`delegate_capability` tool executes the selected item in both cases, using the
same Root ToolNode and native approval/resume. Entry's `delegate_once` is only a
handoff, not a second execution tool. A one-off receipt is conversational
evidence, not a plan acceptance record.

Normal completion shares the existing delegation boundary for pending input
and compaction, then returns to Supervisor to close the direct request with
one tool-free reply. This does not invoke the planner. A run-scoped result
carries the delivery outcome and attachments, then clears at reply or the
next fresh run. Review rejection and cancellation stop the run as before.
