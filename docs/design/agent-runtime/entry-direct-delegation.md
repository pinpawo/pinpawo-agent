# Entry direct delegation

Status: draft.

Entry can answer now, start a managed plan (`plan_request`), adopt an unfinished
plan (`continue`), or request one self-contained Capability execution
(`delegate_once`). Capability questions can be answered from the catalog.
Requesting current evidence or an action is a separate intent.

Entry passes the Capability name, objective and briefing to Supervisor.
Supervisor can execute that one request directly, without creating, adopting
or updating a plan. A planned execution uses the same Supervisor operation:
the plan identifies the current item and receives the delivery for acceptance;
the shared operation executes and settles one delegation. Both paths use the
same Root ToolNode and native approval/resume. A one-off receipt is conversational
evidence, not a plan acceptance record.

Normal completion shares the existing delegation boundary for pending input
and compaction, then returns to Supervisor to close the direct request with
one tool-free reply. This does not invoke the planner. A run-scoped result
carries the delivery outcome and attachments, then clears at reply or the
next fresh run. Pet Agent records the selected execution details and attachments
on the final message; Host forwards those fields without walking earlier
Capability tool results. Review rejection and cancellation stop the run as before.
