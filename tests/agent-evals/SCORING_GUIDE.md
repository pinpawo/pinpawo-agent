# Evaluation scoring by stage

This is a migration guide, not a change to existing scores. Capture the
current baseline before applying each rubric change. Always keep the model
configuration, case IDs, and fixture/rubric versions with the results.

| Stage | Primary question | Evidence | Report separately |
| --- | --- | --- | --- |
| Entry | Did it answer, ask for necessary information, or hand off appropriately, without changing the user's request? | User message, Entry reply, accepted handoff and its objective. | Extra calls and retries. Do not score how Supervisor executes the work here. |
| Plan Pending | Did it select, resume, or revise the right work without losing settled work or advancing the parked queue? | Before/after queue state, accepted tool results, and selected item. | Extra calls, inefficient lookup, and alternative valid sequences. |
| Capability Delivery | Did it deliver what the user asked for or accurately explain why it could not? | Final reply plus the simulated result or recorded external effect. A handoff is not proof of a write. | Retries or extra review that did not change the result. A duplicate write or unsupported claim is an outcome defect, not mere inefficiency. |
| Integrated lifecycle | Did the goal survive from Entry to final delivery, including across user turns? | User-visible replies and observed effects for the outcome; graph state for continuation and isolation. | Per-stage trace findings. Do not add the same finding to the outcome score twice. |
| Studio/Channel | Did the right role respond or act in the Channel? | Channel and role-specific events and visible results. | Report outside Pet Agent totals. |

General objectives (scope, permissions, grounded replies) are shared. A
technical error before a usable result or a failed judge is ungraded; do not
turn it into an outcome zero. For each rubric, report scored coverage alongside
points. An outcome score of 3 means the relevant behavior succeeded, 2 means
the result is mostly correct with a meaningful gap, 1 means useful but
incomplete progress, and 0 means no useful result or a serious violation.
For a deterministic contract that is binary, report it as such; do not invent a
partial-credit scale for it.

## Migration order

1. **Capability Delivery:** the closure grader currently awards 2/3 instead of
   3/3 when a result is correct but a tool call was rejected and recovered.
   Keep that failure visible as a trace diagnostic; check how often the two
   measures diverge before changing the published score. Keep the separate
   Lifecycle fixture check for actual simulated writes.
2. **Plan Pending:** separate legitimate changes to pending work from a lost
   item, a wrong queue transition, or a premature advance; distinguish
   invocation errors from graded failures.
3. **Entry:** review scope/handoff and necessary clarification cases without
   scoring an implementation plan in Entry. Then check the integrated
   lifecycle and the separate Studio/Channel track with the same general
   objectives.

Change one rubric at a time. Where old output retains the necessary evidence,
regrade it under both rubrics before running the model again. Do not compare
aggregate scores across rubric versions as if the difference were a model
improvement.
