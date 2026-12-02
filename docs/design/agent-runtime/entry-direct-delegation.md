# Entry direct delegation

Status: draft.

Entry can answer, open a managed plan (`plan_request`), adopt an unfinished plan
(`continue`), or request one self-contained Capability execution
(`delegate_once`). A capabilities inquiry can be answered from the current
catalog; asking for current evidence or an action is a separate intent.

The one-off request supplies the Capability, an objective and a briefing. Its
native tool call is passed to the existing root Capability node. Both routes
share the catalog authorization, executor, approval/resume, result receipt and
delegation boundary. The receipt for `delegate_once` has no plan item identifier,
so it participates in shared execution history without counting as plan progress.
The checkpoint preserves the original native call across approval; there is no
temporary plan or separate recovery state.

After a result, the normal delegation boundary can interrupt for pending input
or compact history. Otherwise, a tool-free model call answers from the result
and attaches only execution-backed deliverables. An explicit review stop ends
the run through the same route as a planned delegation. The saved Supervisor
plan is untouched, and no Supervisor model is invoked on this path.
