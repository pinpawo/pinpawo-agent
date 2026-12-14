# Supervisor 双队列与单项委派

第一阶段 Supervisor 双队列已通过 [#1131](https://github.com/pinpawo/pinpawo-agent/pull/1131) 合入 `main`。第二阶段的 Entry 单项路由仍是提案。本文记录合入的接口和下一阶段的范围，运行时完整约定见 [Root、Supervisor 与 Capability 的状态与交接](run-scoped-supervisor-session.md)。

## 已合入的 Supervisor 结构

Supervisor 接纳工作、选择当前项并交接。Root 接收已确定的工单，通过同一个原生 `delegate_capability` 执行，按原调用 ID 返回结果。

```mermaid
flowchart TD
  SP["Supervisor · submit_work(source=plan)"] --> P["有序计划 · 首个待办"]
  SW["Supervisor · submit_work(source=independent)"] --> O["本轮独立位置 · 最近一次成功提交"]
  P --> S["Supervisor · delegate_capability(briefing?)"]
  O --> S
  S -->|"原生调用加完整快照"| D["Root · 校验并执行已选项"]
  D -->|"同一 toolCallId 的回执"| R["Supervisor · 根据交付决定下一步"]
```

| 工作来源 | 状态与选取 |
| --- | --- |
| Plan | 使用 `runSupervisorState.plan`。每项拥有 ID 和进度，按顺序取首个待办。`adjust_plan` 修订剩余工作，`review_current` 记录当前项的进度。 |
| Independent（Once） | `independentWork` 是 Supervisor 本次调用私有的单项位置。成功提交用新工作项和新 ID 替换原项，提交失败保留原项。每次调用开始时这个位置为空。 |

`delegate_capability` 优先使用已提交的独立项，否则取本轮已采用计划的首个待办。模型明确决定何时提交和委派，工具根据状态取项。两种工作共用 `{ id, capability, objective }` 作为已接纳的 `WorkItem`，由运行时生成 ID。补做同一计划项沿用工作项 ID，新一次委派有自己的 `toolCallId` 和 `delegationId`。

## 正常路径与执行中切换

### Plan 和 Once 的回程

```mermaid
flowchart TD
  E["现有 Entry · plan_request 或 continue"] --> S["Supervisor · 选择提交或推进工作"]
  S --> W["delegate_capability → Root 执行 → 配对回执"]
  W --> R{"实际工作来源"}
  R -->|"Plan"| P["review_current 记录进度 · 按需要推进或回复"]
  R -->|"Independent"| O["报告本次交付 · 结束本轮"]
  O -.->|"用户后来明确继续 · Entry continue"| C["采用已保存的计划 · 沿用原项 ID"]
```

第一阶段的生产 Entry 仍提供直接回复、`plan_request` 和 `continue`。Supervisor 经现有入口也能[选择提交独立工作](../../../tests/agent-evals/src/supervisor-work-mode.test.ts)。Plan 中 A 完成后如果委派了独立的 C，C 独立交付并结束本轮。B 保持待处理，用户后来明确继续、Entry 调用 `continue` 后，才按原工单 ID 推进 B。

跨轮插入任务时，原计划能否保留取决于 [Entry 的路由选择](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)。`continue` 会采用未完成的计划，`plan_request` 会先清空已保存的计划。即使 Supervisor 随后选择 Independent，也无法通过这次交接取回原计划。两种行为都有 [Entry 回归测试](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.test.ts)。

纯 Plan 路径以原顺序推进。Worker 报告当前项完成后，Supervisor 用 `review_current` 记录状态，再决定下一项或最终答复。计划需要补做时，Supervisor 可以再次委派原项，在新调用的 briefing 中交代剩余工作。

### 执行期间收到新输入

Plan 与 Once 之间的显式打断沿用[新输入、取消与结算边界](incoming-input-boundary.md)。在旧 run 仍执行时，显式取消使它停止并结算，随后新 run 才进入 Entry。普通新消息按现有队列规则处理。已有原生审批仍关联原调用，审批恢复沿用原 checkpoint。

计划进度和已返回的结果保留。已经发生的工具动作仍然有效。如果计划项已返回、尚待验收，用户以后明确继续时，可用该项原回执验收，无需重跑工具。独立项只有本轮的待执行位置，新的请求重新经 Entry 路由。

<a id="supervisor-structure-proposal"></a>

## Supervisor 的接口定义

### Tools → Command → 可写状态

通常使用下列五个 Supervisor 工具。Entry 显式发起 Once 时，首次只提供 `capability_details`、独立形式的 `submit_work` 和 `delegate_capability`；收到回执后只保留只读的 `capability_details`。自然回复由原生 AIMessage 提交。

| 工具 | 模型输入 | 成功后的写入 |
| --- | --- | --- |
| `capability_details` | `{ names: string[] }` | 本地 Command 更新配对 `messages` 和 `disclosedCapabilityNames`。 |
| `submit_work` | `{ source: 'plan', tasks }` 或 `{ source: 'independent', capability, objective }` | Plan 更新 `runSupervisorState`，独立工作更新 `independentWork`。配对回执给出已接纳的计划或工作项。提交和执行是两次显式工具调用。 |
| `review_current` | `{ completed: boolean, reason: string }` | 本地 Command 返回配对回执和计划状态。有实际返回交付的当前项可标为完成；未完成时保留待办。 |
| `adjust_plan` | `{ tasks, currentTask: 'keep' \| 'replace', reason, adjustedGoal? }` | 本地 Command 更新剩余计划，保留已完成项。`keep` 沿用当前项 ID、Capability 和既有证据，`replace` 为新项生成 ID。 |
| `delegate_capability` | `{ briefing?: string }` | `Command.PARENT` 指向现有 Root `capability` 节点，提交原生调用、完整交接快照及能力披露。有已发生的计划变化时随交接提交计划状态。 |

计划提交和修订的 `tasks` 都是 `{ capability, objective }` 的有序数组。独立提交只准备一个工作项。已有未完成计划时，计划提交会返回错误；修订适用于本轮已采用的计划视图。两种委派都在调用 `delegate_capability` 时生成本次 briefing，省略时执行 briefing 为空字符串。

本地 Command 留在 Supervisor 工具循环。业务校验失败返回配对错误。包含计划变更或委派的多工具批次由现有 guard 整批退回，模型可逐个重试。选择逻辑在 Supervisor 的委派工具内。源码见 [Supervisor 工具绑定](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)、[协议](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol.ts)及[控制校验](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)。

### Supervisor 交给 Root 的接口

```ts
type WorkItem = { id: string; capability: string; objective: string };
type SelectedWork = {
  item: WorkItem;
  briefing: string;
  goal: string;
  origin: { source: 'plan' | 'independent' };
};
type PendingDelegation = SelectedWork & {
  runId: string;
  toolCallId: string;
};
```

[`delegateCapabilityTool.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts) 从已接纳的状态生成 `SelectedWork`。Plan 使用当前验收目标（有 `adjustedGoal` 时优先使用它），独立项使用本轮请求目标。模型的原生调用参数保持 `{ briefing? }`。Root 私有的 `runPendingDelegation` 保存一次待执行快照，原生审批暂停期间保留该快照。

Root 读取匹配当前 run 和原生调用 ID 的快照，再检查能力清单和执行授权。审批恢复使用已保存的完整工单、目标和 briefing。Plan 与 Once 共用一条执行路径，由 [Root 执行图](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts) 把已选工单交给 Worker 子图。

<a id="delegate-argument-origin"></a>

### delegate_capability 的入参从哪里来

| 产生方 | 交给下一层的内容 |
| --- | --- |
| 现有 Entry | `plan_request({ goal })` 发起工作。`continue` 接续已有计划，用户调整目标时可传 `goal`。用户请求和约束沿正常本轮上下文提供。 |
| 第二阶段 Entry | `delegate_once({ objective })` 把单项执行目标交给同一个 Supervisor。能力选择、工单确认和 briefing 留在 Supervisor。 |
| Supervisor 模型 | 通过 `submit_work` 提交计划项或独立项，看到配对确认后，通过 `delegate_capability({ briefing? })` 显式发起执行。 |
| Supervisor 工具 | 选取已确认的工单，取可信目标和实际来源，绑定运行身份和调用 ID，传给 Root。 |

例如「实际确认这个工作区能否使用 Git」。第二阶段 Entry 传单项目标。Supervisor 接纳一项能力和目标，再调用 `delegate_capability`，在 briefing 中给出核对目录及需要返回的证据。单纯询问有哪些能力仍由 Entry 判断能否直接回答。

### delegate_capability 返回后，谁可以写状态

| 时点 | 写入和处理 |
| --- | --- |
| Capability 结算 | Root 写原调用 ID 对应的 ToolMessage，并更新委派计数和会话授权，清空 `runPendingDelegation`。回执的 artifact 保存实际工作项、briefing、目标、来源、执行结果和适用的附件。用量记录在消息元数据中。 |
| Root 回程 | 正常结果经 [`delegationBoundary`](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/delegationBoundary.ts) 通知、检查中断及按需压缩，再回 Supervisor。审批拒绝和取消由 [`afterCapability`](../../../packages/pet-agent/src/agent/orchestrator/runtime/routes/afterCapability.ts) 结束本轮；执行前拒绝和终止异常沿现有错误出口处理。 |
| Supervisor 推进 | [`review_current`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/reviewCurrentTool.ts) 根据委派交付记录当前 Plan 项的完成状态。Root 的执行结算本身不会验收计划。独立回程保留已停放计划的完整快照。 |
| 附件 | [`replyDeliverables.ts`](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts) 从本轮匹配的结构化回执选取已验收 Plan 项和独立交付的附件。混合工作可在同一回复携带两类有效附件。 |

[上下文压缩](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.ts) 以工作项 ID 保留当前回程、待验收项及最终回复所需的调用与回执，调用和回执继续按 `toolCallId` 配对。Host 用 `capability-v7` 隔离旧 checkpoint，原目录保持可查。升级边界见 [#1135](https://github.com/pinpawo/pinpawo-agent/issues/1135)。同一工单跨委派续用工具消息的规则见 [Worker 的工单上下文](run-scoped-supervisor-session.md#worker-work-item-context)（[#1134](https://github.com/pinpawo/pinpawo-agent/issues/1134)）。

## 推进计划

### PR 1 · Supervisor 结构已合入

[#1131](https://github.com/pinpawo/pinpawo-agent/pull/1131) 落实了以下结构验证。旧草案的数组候选和索引选择已由单项替换与顺序选取的契约取代。

1. **计划路径**。真实 Supervisor 图按顺序委派、使用原回执验收并推进下一项。[委派回归](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/handoff.test.ts)
2. **独立路径**。连续成功提交 A、B 后只委派 B；校验失败保留最后一次成功的独立项。验证旧计划完整快照。[队列回归](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workQueues.test.ts)
3. **审批**。暂停时保留同一原生调用和交接快照；批准后执行一次，拒绝和取消按已有路径结算。[审批设计](review.md)
4. **回程顺序**。核对 Root 结算、回程、压缩与 Supervisor 写入的时序，覆盖无交付、可纠正错误、拒绝和取消。[回程轨迹测试](../../../packages/pet-agent/src/agent/orchestrator/supervisorReturnTrace.test.ts)
5. **状态与附件**。验证独立项交付和附件可沿现有回复协议返回，以及与 Plan 附件的本轮关联。[Host 附件测试](../../../services/host/src/agent/supervisorAttachments.test.ts) · [评测说明](../../../tests/agent-evals/src/README.md)

### PR 2 · 接入 Entry 的 Once 入口

早期草稿 [#1124](https://github.com/pinpawo/pinpawo-agent/pull/1124) 从 Entry 直达 Root。后续草稿 [#1136](https://github.com/pinpawo/pinpawo-agent/pull/1136) 已实现经 Supervisor 的单项路由，关闭时未合并。本节描述 Entry 显式发起独立执行的路径。

例如，撰写报告的计划还剩校对。用户临时要求「先查一下当前 Git 分支，报告稍后继续」。Entry 需要把查询交给 Supervisor，同时保留校对工单。返回分支名后结束本轮，直到用户明确说「继续校对」才恢复原工单。

Entry 的三个工具共用同一个 Supervisor 交接，直接传本轮执行方式，不从历史消息推断。
`delegate_once({ objective })` 只交接本次独立目标，保留原计划。Supervisor 首次以 `mode: 'entry', work: 'once'` 进入，通过 `submit_work({ source: 'independent', capability, objective })` 接纳工单，再调用 `delegate_capability({ briefing? })`。独立回执以 `mode: 'boundary', work: 'once'` 返回，Supervisor 收尾时不再暴露写入工单或再次委派的工具。完整用户请求、引用及约束继续沿本轮上下文传入。直接回复、`plan_request` 和 `continue` 维持现有职责。

**另需验证 Entry 误调用工具的情况。** Entry 直接调用 Supervisor 的 `delegate_capability` 时，工具查找失败，调用没有到达 Worker。[已有评测样例](../../../tests/agent-evals/src/decision-eval-scenarios.ts) 在历史中包含这类失败。新增入口能否减少误调用仍需实测，不能由单项执行成功推断。

验收应覆盖以下行为。

- 区分能力询问、明确的单项执行、跨项新计划和继续旧计划。单项路径通过真实 Entry → Supervisor → Root，Worker 实际执行一次并走原回程。记录 Entry 到执行开始的模型轮次和耗时。
- 在含历史委派回执的多轮对话中，分别记录 Entry 首次是否调用了未提供的工具、是否改用合法入口、最终是否实际执行。仅收到文字回复不能算作执行成功。
- 保留已有未完成 Plan。独立结果交付后结束本轮，用户明确继续后仍用原工作项 ID 推进。覆盖独立执行拒绝及批准、取消后的原生审批边界。
- 在 Plan → Once、Once → Plan 两个方向验证显式打断，确认旧 run 结算在新 run 进入前。另验证普通新消息按现行输入队列处理。
- 覆盖跨轮附件归属。Plan A 已返回文件但尚未验收时，另起 Once B 只交付本轮文件；后来 `continue` 可验收 A 的原回执，不重跑也不自动重挂旧文件。

在测试 Host 验证完整入口链路。上线前核对不同 checkpoint 版本的审批边界。脚本模型和真实模型的结果分别报告。
