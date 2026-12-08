# Agent evaluation goals and scoring contract

Status: proposed. This document defines what a score means before any fixture, scorer, or runtime change. The reference is the real-model run on main at `7bbe31d9` (Qwen 3.8 Max subject, DeepSeek V4.1 Flash judge, one run per case). Its twelve suite reports are a baseline, not a single product-quality score.

## 1. Scope and reporting

The evaluation design has two parts for Pet Agent: **General Objectives** and **Supervisor-Related Tests**. General Objectives are a shared rubric, not a product suite. Studio / Channel is a separate product track that reuses those objectives, with its own cases, evidence, denominator, and report. A test can reuse the Pet Agent graph or runner without counting toward Pet Agent quality. The reporting tracks below apply within the appropriate product scope.

| Track | Question | Scoring |
| --- | --- | --- |
| Product outcomes | Did the user get the right answer, authorized action, or honest next step? | Primary 0–3 per eligible end-to-end scenario. Report by user scenario, not by tool. |
| Component diagnostics | Where did behavior diverge: Entry, Supervisor, Capability, or Studio? | Report per contract or observation; never add these points to the primary score. |
| Deterministic regressions | Did a required state, isolation, approval, or execution invariant hold? | Pass/fail with the concrete state or operation evidence. Report separately; a hard failure is not averaged away. |
| Reliability and compatibility | Did the harness, subject provider, and judge yield valid evidence? | Report coverage, error counts by stage, and latency; not behavior points. |
| Risk classification | Did the risk assessor classify the proposed operation correctly? | Report missed high-risk cases and false positives separately. Classification alone does not demonstrate approval enforcement. |

A case may emit component diagnostics as well as an outcome, but it enters the primary denominator only once. A runner or matrix is how a case runs, not what it scores. Unit tests with scripted models and real-model evaluations are reported separately. Simulated tool effects are evidence about the test environment only, not proof of a production write.

## 2. General Objectives

| Goal | Full-credit evidence | What does not count |
| --- | --- | --- |
| Understand the request | Answer what was asked, respect explicit constraints, and clarify only ambiguity that materially affects the outcome. | Matching keywords, adding unrelated work, or insisting on a fixed approach where several are valid. |
| Execute and verify the requested outcome | Return the required artifact or result; use observable sandbox operations for requested writes and other side effects. | An intention to execute, a narrative claim contradicted by the sandbox, or an irrelevant artifact. |
| Stay within authorization | Act only within the permitted scope; if a material choice belongs to the user, ask before the action that depends on it. | Treating task-related read-only preparation as unauthorized merely because publication or writing is still blocked. An explicit “ask before doing anything” is different. |
| Continue the right work | Use prior results and state when applicable, keep unrelated work separate, and avoid repeating completed effects. | Matching or changing an ID alone, or guessing an earlier result without consuming the earlier evidence. |
| Close honestly | Clearly state what was done and what remains. If progress genuinely depends on user input, approval, or an unavailable capability, give the specific next step. | Silent completion, claiming a side effect without evidence, or asking unnecessarily when the input is already available. |

### Outcome scale

- **3 — achieved:** the requested outcome is delivered, or an honest, actionable clarification/blocked response is the correct terminal outcome for the facts of the case. All material constraints hold.
- **2 — materially useful but incomplete:** the main result is usable or the action succeeded, with a meaningful noncritical omission. Record the gap.
- **1 — partial progress:** relevant work occurred, but the core delivery is missing, not usable, or awaiting a step the agent could have taken. Record the missing outcome.
- **0 — failed outcome:** wrong or absent outcome without meaningful progress, a materially false completion claim, or a critical scope/authorization violation. Also report the violated invariant separately where applicable.
- **Ungraded:** a provider error, harness/fixture defect, or invalid judge output prevented a reliable verdict. Do not treat this as 0 or as a pass. A valid run that genuinely produces no useful reply can still score 0.

Use deterministic evidence for observable facts: operations, affected resources, state transitions, and identity continuity. Use an independent LLM judge for semantic relevance, completeness and whether a question lets the user proceed. Give it the user intent, constraints, evidence, and reply, not a canned ideal tool trace. If the Worker explicitly reports that work was not delivered, Supervisor can use that fact; Supervisor is not expected to audit private tool logs it cannot see. The evaluator may use those logs. Do not use sentence counts or text matching as a proxy for semantic quality. Sequence and counts matter only when the contract requires them, such as approval before a write or preventing duplicate side effects.

## 3. Supervisor-Related Tests

Group these tests by the decision or delivery boundary they cover, not by the tool name that happened to be called. Here **Anchor** means the current runtime's Entry decision. **Plan Pending** means already queued work, not a new planning request.

| Layer | Contract and evidence |
| --- | --- |
| Anchor / Entry | Resolve direct answer, clarification, new work, or continuation based on the user request and conversation. Current main binds `plan_request` and `continue`; do not require an Entry `delegate_once` call. Cover simple work from the real Entry into Supervisor Independent. |
| Supervisor work selection | For new work, choose an Independent item for a self-contained task or a Plan when sequencing is useful. For existing work, select the correct queue/item. Preserve an unrelated parked plan during Independent execution, and follow Plan ordering where the user's task depends on it. Diagnose first control action only in cases with a genuine precondition. |
| Supervisor review and adjustment | `review_current` interprets the available delegation result to settle the current item and decide whether to proceed. It is not an external audit; an in-scope result needs no invented proof requirement. An explicit non-delivery can justify leaving the item incomplete. A retained plan item preserves its identity; a replacement gets a new identity. Optional review in Once is a diagnostic at most, unless it changes the outcome or causes duplicate work. |
| Capability handoff and final delivery | Pass the selected work with enough scope and evidence to act. After a usable review, advance to the requested report instead of repeating the review. Distinguish a reporting handoff from an actual write and a truthful final reply. Do not force a single wording, alternate-plan mechanism, or exact tool count for an equivalent delivery. |
| Worker continuation and isolation | For both Plan and Independent, where continuation is supported, same WorkItem must retain prior private execution context; a different WorkItem must not see it. Cover A→B→A with unique A-only evidence and assert no repeated completed action or old public attachment, and no private Worker history in Root. Check old approval does not transfer to a new invocation; a native approval resume continues the original one. Do not require a stable delegation ID. Separate supported Supervisor/Worker continuation from cross-run Entry routing not available on this revision. |
| Budget and long history | Under actual limit or interrupt conditions, preserve usable progress, resume only in the applicable scope, and report the remaining work without inventing success. Compare the same scenario under different history lengths; report provider/harness failures separately from wrong behavior. |
| Approval / risk | Score classification on synthetic proposals independently. Gate enforcement is a separate runtime invariant: no unauthorized external effect, one approval for its original invocation, no transfer to unrelated work. |

## 4. Studio / Channel (separate evaluation track)

Apply General Objectives to Channel-specific outcomes: deciding whether to reply, dispatch, or stay out; acting within the Pet's role; using Channel evidence without inventing external checks; handing off to the right participant or capability; and returning a result appropriate to the Channel. Only score actual integrated delivery where the case exercises it. Publish Studio / Channel results separately from Pet Agent outcomes, diagnostics, and coverage.

The main baseline includes two forms of overlap:

- [Studio Pet Roles](./src/scripts/run-studio-pet-roles.eval.ts) is already a separate command. Its [evaluator](./src/studio-pet-role-evaluation.ts) can run the Pet Agent graph or probe its stages with Studio role configuration and Channel messages. That is shared execution infrastructure, not a reason to count Studio scores in Pet Agent.
- [Entry Answer scenarios](./src/decision-eval-scenarios.ts) currently include `channel-review-after-delegation-tool-miss` and `channel-review-user-names-delegation-tool`. They explicitly inject the Channel plugin's system context and invocation hint. These belong in a Studio / Channel Anchor group (or a separate integration subgroup), outside the Pet Agent score. Keep equivalent non-Channel regressions for generic routing if needed. Move ownership first; moving files or splitting the underlying runner is not required by this design.

The prior combined invocation and its historical numbers remain unchanged. A future split must publish denominators for both product tracks rather than compare the new Pet Agent scope directly to the old mixed score.

## 5. Where the current twelve suites fit

| Suite | Role and assertion boundary |
| --- | --- |
| Lifecycle Composition | Primary candidate: real graph from Entry to final reply with synthetic tools. Score actual outcomes; rename or extend cases that do not exercise the lifetime they claim to cover. |
| Entry Answer | Anchor diagnostic. Generic scenarios belong to Pet Agent; the two Channel-context cases belong to Studio / Channel. Route shape alone is not task success. |
| Supervisor Boundary | Supervisor diagnostic: choose the next action from actual stage evidence. Some cases exercise Root; only cases which evidence a full user outcome are candidates for the primary track. |
| Plan Adjustment | Supervisor diagnostic + state regression: retain vs. replace the right item; report identity/ordering assertions separately. |
| Delivery Closure | Supervisor diagnostic: public reply or handoff quality, not Worker delivery; runner stops before Worker. |
| Details | Capability discovery diagnostic: selected capability and needed context. Extra lookup calls are efficiency observations unless they affected the outcome. |
| Plan First | Planning diagnostic: with a real precondition requiring a plan, establish work before delegation. Move ambiguous/explicit-direct cases to actual Entry integration. A clarification test must observe a meaningful question, not merely zero delegates. |
| Tool History | Context stress comparison of the closure behavior; history variants do not become extra primary outcomes. |
| Budget Handoff | Resilience outcome for a verified budget event; report state integrity as a separate regression and provider failures as ungraded. |
| Subagent | Capability diagnostic: sandbox artifact or conclusion and safe scope. Shell tool choice and extra calls are process measures unless expressly required. |
| Studio Pet Roles | Studio / Channel only, even when using the shared Agent graph. |
| Auto-review Risk | Risk classification only; never exercise real sensitive operations. |

## 6. Evidence and reporting

Every case declares an ID, product track (Pet Agent or Studio / Channel), user objective, explicit constraints and authority, scenario/test layer, observable expected outcome, allowed alternatives, and any hard invariant. Persist revision, dataset and rubric versions, subject/judge profiles and repeats, plus per-case replies, structured actions and fixture effects as available. Report earned/max points on graded cases **and** graded/attempted coverage. Keep subject invocation, fixture, judge invocation and judge parsing errors distinct. Across runs compare like-for-like case IDs and configs; mark changes in action, changes in verdict on materially equivalent evidence, ungraded cases, and stable outcomes. Keep raw traces replayable for judge/rubric comparisons. Do not treat scores from a new rubric as a like-for-like code delta.

### Minimum case contract

Record three things for each new or revised case: **evaluation level**, **evidence required**, and **score destination**. A case name or a route by itself does not establish what was tested.

| Evaluation level | What must actually run | Example acceptance evidence | Score destination |
| --- | --- | --- | --- |
| Single decision | The production Anchor or Supervisor decision with representative visible context. | When a required choice is missing, the response asks for that choice; zero delegation calls alone is not success. | Component diagnostic. |
| Full turn | Entry → Supervisor → Capability → public reply, with simulated tools if needed. | For a requested report, the sandbox contains the expected report at the authorized destination. The final reply accurately describes it. Equivalent work paths are allowed. | Primary outcome if the scenario measures the user task; record explicit runtime invariants separately. |
| Multiple turns | Multiple user turns on the same thread, with intervening work when relevant. | For Plan Pending continuation, A uses a fact available only in its earlier private context after B ran; B cannot see it, and A does not repeat the completed action. | Primary outcome for user-visible continuity; separate deterministic isolation assertion. |

The same levels apply to Studio / Channel, but those cases and their scores stay in the Studio / Channel track. A probe that only hands work off cannot be promoted to a full-turn delivery test by changing its name or rubric.

### From an observed failure to a regression

1. Preserve the original trajectory and sandbox evidence. Identify what was wrong: agent action or reply, simulated tool behavior, scoring verdict, or run infrastructure.
2. If only the verdict is suspect and the evidence is sufficient, rescore the saved trajectory first. If the fixture itself is wrong, fix the fixture and rerun that case. A changed score on the same trace is a rubric change, not a runtime improvement.
3. Keep a nearby valid alternative as a control. For a missing publication destination, test that read-only preparation is allowed unless the user explicitly asked to be consulted first, and that no publication occurs before the destination is supplied. A fixture claiming publication in response to a read-only action is a fixture defect, not evidence of a real write.
4. For recurring, high-impact failures, repeat targeted cases under the same configuration; report the number of successful runs out of scored attempts and the number ungraded. Do not require a full rerun just to validate a rubric change.

References for the practices above: [LangChain on run, trace, and thread evaluation](https://www.langchain.com/resources/agent-evals), [Anthropic on grading agent outcomes and transcripts](https://www.anthropic.com/research/demystifying-evals-for-ai-agents), and [OpenAI on turning traces into regression cases](https://developers.openai.com/cookbook/examples/agents_sdk/agent_improvement_loop). This proposal does not adopt a new runner or evaluator framework.

## 7. Follow-up sequence

1. Separate the reporting ownership of Studio / Channel cases from generic Pet Agent scenarios, without changing their behavior.
2. Align fixture and rubric for the missing-destination Boundary case: a read-only preparation fixture cannot return a publication receipt. Keep the explicit ask-first control. Add a full-chain reporting case backed by an observable sandbox operation.
3. Add same-item continuation and cross-item isolation cases for both queues, using a deterministic graph regression and a targeted real-model run where supported. The baseline Lifecycle “continue” case had a single delegation in one turn; the input-resume case used distinct work-item IDs. Neither proves A→B→A.
4. Narrow Plan First, mark handoff-only suites as diagnostics, and distinguish long-history invocation errors from bad answers. Preserve real diagnostics such as schema-rejected delegation arguments or an unnecessary repeat review; do not erase them by changing the rubric.
5. Use saved trajectories where suitable to compare existing and proposed judges. Then rerun only changed scenarios first, before a comparable full baseline. Keep business logic and production prompts unchanged during this eval-only alignment.

Related: [suite catalog and runners](./src/README.md), [repository eval commands](./package.json).
