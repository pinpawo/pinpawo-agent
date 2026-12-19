# Root、Supervisor 与 Capability 的状态与交接

状态：已接入运行图，本文为待 review 的工作设计稿。
[PR #1131](https://github.com/pinpawo/pinpawo-agent/pull/1131) 接续
[PR #1130 的双队列设计草案](https://github.com/pinpawo/pinpawo-agent/pull/1130)，本文记录现行的有序计划、单项独立队列和共用委派交接。
尚未实现的调整在对应章节标明。
早期实现来源为 [PR #798](https://github.com/pinpawo/pinpawo-agent/pull/798)
及 [PR #799](https://github.com/pinpawo/pinpawo-agent/pull/799) 的提示职责与自主调整改动。

Root 状态、Entry `continue`、Supervisor 消息交接、Capability 执行及 Host 计划投影已统一接入。
Supervisor 将已确认的工作项、briefing、执行目标和来源一并写入私有的 `runPendingDelegation`，与这一次原生调用绑定。Root 从这份快照取得执行数据。

## 核心结构

Root 承载会话、整体执行流程和 checkpoint。Supervisor 在这个流程中负责规划、验收和
调度，工作上下文是 run-scope。Capability executor 独立负责具体执行。

设计方向是让模型决定如何完成任务，让程序维护权限、消息协议、状态提交和恢复等
执行约束。Supervisor 在任务执行返回后检查方向与结果，不接管 executor 内每一次
工具选择。executor 可以在任务和授权范围内自主探索。

**Supervisor 保留计划与验收调用及其确认；委派由 Supervisor 的同一次 delegate_capability
调用交给 Root 执行，Root 返回配对的实际结果。委派不生成局部确认，不生成第二次调用，
也不增加中间 proposal 状态。**

| 部分 | 职责 |
| --- | --- |
| Root | 保存状态与消息，落实调度更新，执行节点路由，管理入口、checkpoint、暂停、失败和回复发布 |
| Entry Answer | 非原生恢复运行的入口，结合用户输入与已有状态，回答、发起规划或继续工作 |
| Supervisor | 使用 createAgent，依据整体状态决定计划、验收和后续执行；不在内部执行 Capability |
| Capability 工具执行 | Root 按 Supervisor 的一次 `delegate_capability` 调用交给 Worker 子图执行，以同一调用 ID 返回结果 |

工具调用是对外边界，executor 是内部实现：一次调用内部仍完成
briefing → Toolkit 绑定 → createAgent 执行 → finalize → 交付，再返回对应 ToolMessage。
这些步骤不是 Root 上的多次工具调用，也不需要因工具化拆掉原 executor 封装。

Subagent 向 Capability 返回本次执行的 `output` 文本（无交付时为 `null`）、原生消息和产物；
finalize 可以直接替换 `output`，不必向私有历史追加一条消息再通过消息 ID 查找交付。
executor 将 output 包装为交付事实，由 Root 写入配对的 ToolMessage；交付引用与
内部消息 ID 不耦合。不再生成 Announce，不保留 `announceMessageId` 交付选择接口。
Subagent 只从本次新增的有效回复提取 output，不能把旧回复、工具调用或预算停止提示
当作本次交付；是否完成任务仍由 Supervisor 验收。

<a id="current-ownership-and-lifetime"></a>

## 状态：只保存必要事实

Root 用 `runSupervisorState` 保存 Supervisor 的目标、计划和任务进度。以下为[业务状态类型](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state.ts)的简化示意：

```ts
type RunSupervisorState = {
  goal: string | null;
  plan: SupervisorPlan; // 计划项及业务进度
};
```

原生 `delegate_capability` 调用的参数是 `{ briefing?: string }`。Supervisor 将选中的工作项、实际执行的 briefing、目标和来源写入 Root 的私有交接快照，并绑定本次调用身份。执行结束后，配对回执的 artifact 保存执行事实。

计划项使用稳定 ID。`pending / completed / superseded` 分别表示待办、已登记完成和已替换。
生产 Supervisor 取首个待办作为当前项。通过 [WorkQueue](work-queue.md) 指定工作项 ID 再交给 Root 执行的方式仅用于对照评测。
Supervisor 根据用户目标和可见上下文判断完成情况。原始委派回执、历史摘要和用户确认都能提供判断依据。
登记完成只改变计划进度，不增加执行次数，也不生成交付或附件。

每次 `delegate_capability` 都是独立执行，身份从本次工具调用 ID 派生。同一个调用的
原生重放保持身份，不同调用不因计划项相同而复用 delegation ID。Capability 只通过
配对 ToolMessage 返回交付、产物与执行状态，不把内部消息写回 Root 或 Supervisor。
一次交付可能满足多个计划项。Supervisor 可以逐项登记完成，无需每一项都有单独的回执。
若本次没有新交付，Root 仍返回 `missing_deliverable` 错误 ToolMessage，保留这次执行的真实结果。
Supervisor 决定是否补做、修订或回复。运行异常仍走框架错误出口。
审批拒绝或取消以普通终态结束本轮，保留目标与计划；执行结果携带已发生的
`reviewDecision` 事实，Root 输出明确的未执行说明后直接 END，不再进入 Supervisor
或 Capability finalize。没有暂停信号、pauseGate、空输入继续或持久恢复现场。
下一条明确输入从 Entry 开始，只有 Entry 选择继续时才把保留计划带入新 run。
`human_review` 原生审批 interrupt 与批准恢复保持不变；Channel 尚未正式运行，
旧暂停检查点及旧 Channel 绑定不做兼容迁移，不新增恢复入口，也不删除或改写存量数据。

| 信息 | 保存与生命周期 |
| --- | --- |
| 目标、计划、任务进度 | Root 的 `runSupervisorState` 保存，Supervisor 决策；保存后的状态可供后续运行参考 |
| Supervisor 工作消息 | 使用 Root 消息存储并保持工作归属；每个新 run 重置工作视图，不继承上轮工作现场 |
| delegation 调用及结果 | Root 消息与 checkpoint 保存原生调用和配对回执。交接期间的 `runPendingDelegation` 随原生审批恢复，结算后清空 |
| Worker 私有工具调用与回执 | 原生 Worker Agent 的 checkpoint 保存私有消息和当次执行状态 |
| runId、traceId、预算、输入消费 | 复用 Root 必要运行字段；新 run 初始化，原生 interrupt 恢复时保留，不再复制一个 `runSupervisorState.run` |
| 交付、产物、授权、运行出口 | 交付保存在工具结果中；产物索引、授权与运行出口复用必要字段，授权按当前 generation 校验，不由模型任意修改 |

### 渐进披露与原生执行边界（待 review）

Supervisor 结合当前计划和可见上下文决定登记进度、回复、调整计划或调用 Capability。
每次调用前，Supervisor 用 briefing 交代接下来需要完成的工作、可复用结论和必要约束。

运行时不设置 Capability initial/continue 模式，也不自动拼接 review feedback。
`review_current` 记录计划进度。`adjust_plan` 的 `currentTask` 决定是否沿用当前计划项的身份。
Worker 上下文能否续用还取决于下述子图作用域。

<a id="worker-work-item-context"></a>

### Worker 的工单上下文

Host 为 Root 会话提供 LangGraph checkpointer 和线程 ID，具体 saver 由 Host 选择。
仓库里的测试和评测可以用 `MemorySaver` 创建独立会话。独立的 Subagent 可直接运行一次。

Capability 以工单、能力、工作目录和 Toolkit 授权版本确定 LangGraph 具名任务。原 Worker Agent
用 `checkpointer: true` 在该原生作用域保存完整状态。同一工单在同一范围内续做，换工单则进入
独立作用域。两者仍属于原会话线程，由 Host 一起回收。

Worker 在[子图写入消息时](../../../packages/pet-agent/src/subagent/continuation.ts)为自己的回复、工具调用、回执和附件记录
`lane`、`runId` 和 `delegationId`。主会话输入和 briefing 不带 Worker lane。
[消息视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)只在该工单的子图内用
`queryAgentMessages(...).workerHistory(lane)` 读取历次委派的私有消息，保留原归属并排除过期预算通知。
本次新增的消息用 `.delegation(scope)` 精确选取。工单隔离由子图保证，单靠能力名无法区分不同工单。

模型依次收到主会话视图、预算允许且工具调用 ID 无冲突的私有历史、本次 briefing 和本次工具交互。
首次模型响应和本次结算基线一起保存，
Root 只收到本次的公开输出、用量与交付。审批恢复由 LangGraph 接回原委派，沿用相同的作用域
和基线。Host 从当前会话状态继续运行。本地 Host 使用的 `FileSaver` 保留每个作用域的最新状态。

### runSupervisorState 与 snapshot

snapshot 不是另一个对象或状态字段，而是 **已保存的 Supervisor 业务状态在后续读取时的称呼**。
Entry Answer 从保存的 `runSupervisorState` 了解计划进度，从 Root 的可见消息和交付记录获取结果上下文。
不复制一份计划，不引入“候选/采用”协议，也不保存上一轮 Supervisor 实例。
`run` 前缀表达状态属于一次 Supervisor 运行；checkpoint 可保留其历史值供参考，
不代表新 run 自动恢复上一轮 Supervisor 的工作现场。

新 run 重新初始化 Supervisor 工作现场，保留计划与执行事实供后续参考。
Supervisor 在派发前可以看到有限的历史控制示例。旧示例只读，不恢复旧工单或能力披露状态。

## 入口与恢复

新 run 仅由 `buildOrchestratorRunInput` 初始化并绑定用户消息；`prepare` 校验身份，
不再补造另一份 run。Entry 将路由调用与确认提交到 Root 后直接进入 Supervisor，
不通过 `Send` 复制整份 Root state。正常的执行返回带回配对的工具回执，原生恢复读取原 checkpoint。
Entry ToolNode 仅执行当前路由调用；旧 run 的 ToolMessage 不参与本次工具去重，
避免 provider 复用调用 ID 时把新请求误判为已执行。实际调用与确认仍配对保存在 Root。

执行预算统一在 Supervisor 调用前检查，普通执行返回和暂停恢复共用该检查点，
不再增加空的预算节点。Supervisor 最终自然回复直接提交主会话并结束，
不另设 Answer 节点，也不另存 `runSupervisorReply`。
入口、压缩、执行和暂停节点的普通异常统一记录 Root 终止错误；原生 interrupt
和取消不转换成普通失败。回复消息统一标记 runId 与 traceId。

**原生 interrupt 按原生机制恢复；其他情况一律先经过 Entry Answer。**

| 入口 | 处理 |
| --- | --- |
| 原生 interrupt | 恢复原 checkpoint、run、delegation 与调用现场，不重置工作上下文和预算 |
| 其他运行 | 新 run，经 Entry Answer；参考保存的业务状态与可见结果，不自动重放旧调用或恢复旧执行实例 |

Entry Answer 使用 `plan_request` 发起规划，使用 `continue` 表达继续未完成工作：

- `plan_request` → Supervisor Entry mode。
- `continue` → Supervisor Boundary mode，根据已有进度验收、调整或推进。

`continue` 不是原生 resume，也不是 snapshot 采用工具。Entry Answer 可以直接回复，
无需因为有旧计划就进入 Supervisor；直接回复不抹掉已有业务进度。

执行期间收到输入时，Host 可使用 invocation 的 `onDelegationComplete` hook，
在 delegation 结果提交后的独立 Root 边界取消旧 turn，再将队列中的新输入送入上述
Entry / `continue` 路径。立即 system interrupt 也复用现有取消入口。两种方式均保留
真实审批和已提交交付，不构造原生 resume 或重放子任务；队列消费与来源校验仍由
Host 负责。接入与限制见[执行期间的新输入](incoming-input-boundary.md)。

Boundary 不以独立 active delegation 非空作为前提。例如 A 已验收、B 尚未执行，
等待用户后正常结束，新 run 可以经 Entry Answer 进入 Boundary 安排 B，
不复活 A、不重复验收 A，也不重交整份计划。
Entry/Boundary 的校验以计划事实为准，不依赖旧 active delegation 字段。

工作项可以来自计划或一次独立提交。一次 delegation 对应一次工具调用。Supervisor 可以为同一计划项
再次调用 Capability。`workItemId` 延续，新 `delegationId` 标识本次执行，briefing 交代剩余工作。

新 run 的入口不由 AIMessage/ToolMessage 是否存在或是否配对决定。原生 interrupt 可发生在不同位置；
非原生取消或失败不能冒充原生恢复，也不自动重跑可能已产生副作用的执行。

## 消息交接：内部控制与 Root 执行

### 工具职责

Supervisor 在 `runSupervisor/tools/` 定义工具，由 [agent.ts](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 在首次进入和回程时统一注册下表五个工具。所有入口都支持提交计划和独立工单。

`submit_work` 按来源接纳工作。

- `submit_work({ source: 'plan', tasks })` 建立有序计划。委派计划工作时取首个待处理项。
- `submit_work({ source: 'independent', capability, objective })` 准备一项独立工作，返回工作项 `{ id, capability, objective }`。

两种来源的[成功回执](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts)都在原有字段上增加 `executionStatus: 'not_started'` 和 `guidance`，告知 Supervisor 工单已提交，调用 `delegate_capability` 才会启动执行。Supervisor 仍可先向用户澄清。
[归档时](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)只保留提交时的工单或计划，避免回程和后续 run 再次收到“尚未执行”的提示。

`source` 决定提交写入哪一条队列。同时提供两组合法工作字段时，只采用所选来源的字段。工作项 ID 由运行时生成。两种来源都在 `delegate_capability({ briefing? })` 时由 Supervisor 提供本次执行说明，可引用刚收到的交付或用户补充。没有补充时传 `{}`，执行 briefing 为空字符串。

`tools/delegateCapabilityTool.ts` 返回 `Command.PARENT`，让 Root 交接同一原生调用，并用原调用 ID 提交结果。
`controlMiddleware` 负责串行约束和通用错误回执，`workMessages` 标注消息身份及可见范围。

本次调整依据 [Studio E2E #803](https://github.com/pinpawo/pinpawo-agent/issues/803)：
验收与下一步行动分离，由 Supervisor 模型在工具结果返回后继续决定。

| 工具 | 含义与返回 |
| --- | --- |
| `submit_work` | 建立有序计划，或提交一个有明确 capability 和 objective 的独立工作项。 |
| `adjust_plan` | 根据新要求或证据修订剩余工作，返回更新后的计划。参数为 `tasks`、`reason`、`currentTask` 和可选的 `adjustedGoal`。 |
| `review_current` | 将本轮已采用计划的当前项登记为完成或保留为待办，记录判断理由。 |
| `delegate_capability` | 从 Supervisor 当前状态选取已确认的工作，连同目标和 briefing 写入 Root 交接快照。Root 执行该原生调用。 |
| `capability_details` | 返回能力详情，继续模型循环 |

控制工具均不使用 `returnDirect`。模型可以连续调整、验收，之后选择执行、提问或
自然回复。`delegate_capability` 通过 Command.PARENT 交接原调用，Root ToolNode 校验参数并注入执行上下文；
参数错误返回 Supervisor 自纠，不启动 Capability。

Supervisor 用 [`review_current`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/reviewCurrentTool.ts) 登记判断。工具校验本轮计划归属、目标与当前项。模型选择 `completed: false` 时保留待办，之后可补做、澄清或回复。

新要求改变剩余工作时，Supervisor 可以直接调用 [`adjust_plan`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/adjustPlanTool.ts)。修订保留已完成和已替换项，由 `tasks` 给出修订后的待办。已有当前项时，`keep` 让首项沿用原 ID 和能力，可以更新 objective。`replace` 将原当前项标为 `superseded`，为新项分配 ID。两种操作都不查询执行历史。

工具自身校验参数，`wrapToolCall` 把框架抛出的参数解析错误转换为匹配 call ID 的
`status: error` ToolMessage，保留详细校验信息；不在 `afterModel` 重复校验或手动跳转。
不改写模型响应，也不将 SDK 的 invalid_tool_calls 强转为可执行调用。非法 JSON 保持框架原有行为，
本层不承诺自动恢复。计划变更或交接与其他工具混合调用时，整批返回错误回执，供模型逐个重试；
只读详情查询仍可并行。
连续错误由原有 recursionLimit 截断，不在 middleware 内另起无限重试循环。
未知或本轮未提供的工具使用框架原生错误回执（含可用工具名），让模型沿正常工具循环
在同轮修正。错误调用不执行工具、不提交计划或派发 Capability；成功调用仍按原有
schema 与业务约束校验。缺少当前项、选择非法能力等可纠正的决策错误返回错误回执，有计划时附上当前计划，
让模型继续判断；成功的前序控制仍参与最终提交。纠错遵守调用方 recursionLimit，取消、
中断、缺失执行身份与协议完整性错误继续传播。
没有待执行任务不构成失败，也不自动生成答案；Supervisor 通过普通 AIMessage 回复。

### 工具状态与 Root 提交

继续已接纳的计划时，从 Root 传入的计划推进第一项待处理的工作。Once 从尚未采用计划的工作现场开始，Root 保留旧计划及其进度。停放中的计划仍有待处理项时，创建新计划会返回错误。`adjust_plan` 可以操作本次工作视图中的计划，包括 Entry 提供的初始空计划，停放中的计划必须先经 `continue` 采用。

[Root 回程](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts)按计划归属选择工作视图。本轮建立或接管计划后，`runSupervisorState.runId` 与本轮 `runId` 相同，Supervisor 以 `boundary/plan` 继续处理该计划。中途委派的独立项返回时也保留计划视图，独立回执仍归原工单。没有本轮计划时，独立回执按 `boundary/once` 返回。初始路由 `runEntryWork` 始终保留。

Supervisor 每次进入时，`independentWork` 为空。它只保存最近一次成功提交的工作项 `{ id, capability, objective }`。交给 Root 之前，新的独立提交会替换原项，包括它的工作项 ID。提交校验失败时，原项仍可委派。计划工具保留当前独立项。Supervisor 委派时引用最近确认的独立项，执行结果返回后，待执行位置重新为空。提交调用与回执保留在当前 run 的 Supervisor 私有消息中。
内部工具读取最新 state 并通过 Command 更新它，在 ToolMessage 中返回计划事实供模型决策。
这份 state 仅属于本次 invoke；不创建另一套持久会话、proposal 或 nextExecution 槽。

Supervisor 委派时优先使用本次已确认的独立项，否则取已采用计划的首个待办。独立工作的目标取本次请求，计划工作的目标取当前验收目标，修订后优先取 `adjustedGoal`。`origin.source` 来自选中的工作项。Supervisor 将该项、本次委派的 briefing、目标和来源写入私有的 `runPendingDelegation = { runId, toolCallId, item, briefing, goal, origin }`，通过同一个 `Command.PARENT` 把原调用与快照一并交给 Root。

Root 按调用 ID 和 run、task 身份读取同一份交接快照，再根据执行时的能力目录和授权决定是否执行。它用原调用 ID 返回结果。计划来源的交付可通过 `review_current` 验收，有后续工作时继续推进。独立工作保留旧计划，按本次结果回复或决定是否还需要执行。

`submit_work` 接受工作时由运行时生成稳定的项 ID，交接时是 `item.id`，回执里是 `workItemId`。同一计划项补做沿用工作项 ID，每次委派各有自己的原生 `toolCallId`。调用与回执用同一 run 内的 `toolCallId` 配对。

```text
Supervisor: review_current 或 adjust_plan → ToolMessage(更新后的计划)
          → 模型继续判断，直到自然回复或显式 delegate_capability
Root:      原生 Command 提交最终计划 + 消息
          → 提交主会话回复并 END，或执行明确交接的 Capability
```

业务更新由独立工具写入 LangGraph state；模型不能直接提供计划状态或执行快照。
工具通过 Command 更新本次调用的计划 state；Root 接收最终 state，不重放控制消息。委派调用 ID 在本 run 只接纳一次。
工具检查计划归属和能力是否可用。模型决定完成状态和下一步行动。
单次模型响应中的控制调用保持顺序明确，避免并行修改同一计划。

### 生命周期与恢复

计划事实仍只有 goal/plan；执行身份与结果仍保存在 Root 工具消息对。
在自然回复或 Command.PARENT 提交前发生取消或异常，不提交部分内存状态，也不会执行 Capability。
Root 提交后沿用现有 checkpoint / Capability interrupt 恢复，不重放已提交的执行副作用。
delegation 交接只接受 delegate_capability 协议，回复只读取 Supervisor 的自然 AIMessage。
Host 在 `capability-v7` 中读取带 `workItemId` 的执行回执。升级后的会话与 v6 隔离，旧目录保留在原处。
新请求生成完整 UUID 作为 `runId`；审批恢复仍沿用原 run。工单续跑以 `workItemId` 定位对应的 Worker 上下文，不依赖 run 或过去的业务 `taskId`。SDK 不再接收或提供业务 `taskId`；旧交接和回执中残留的该字段读取时忽略，不重写历史。

原生审批暂停时，checkpoint 保存这次调用和完整的 `runPendingDelegation`。恢复时，Root 校验原生参数，并核对调用与快照的 `runId` 和 `toolCallId`。两者匹配后，Root 沿用原工单及其 briefing 完成同一次委派。结算时，结果 artifact 记录实际工单、briefing、`goal` 和区分来源的 `independent` 标记，同时清空私有交接字段。

执行前拒绝和终止错误也清空交接字段。外层取消如果打断了结算，Host 仍只恢复已经存在的原生审批。新 run 经 Entry 开始时会重置该字段。

### 提示与动态上下文

[基础 system prompt](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt.ts)说明 Supervisor 的一贯职责。Supervisor 从主对话、压缩摘要和用户最新输入理解当前要求。[临时上下文](../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent.ts)提供可选的准备提示、能力路由和已披露的文档。工具描述和 schema 说明各动作的用途与参数。

模型看到的计划回执保留 `runId` 和清单条目，省去 `goal` 和 `adjustedGoal`。这项处理也覆盖历史回放和错误反馈。原生工具调用的参数仍可见，包括模型自己提交的调整目标。Root 保留原始回执和完整计划状态，Worker 继续使用委派时选定的目标。

每次进入 Supervisor 时，[进度计算](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workProgress.ts)只统计本轮采用的计划。首个模型请求末尾用一条临时 `HumanMessage` 展示总项数、已登记完成数和首个待办的能力与目标。`superseded` 项退出统计。计划尚未采用或没有可统计项时，省略这条消息。

可见的计划工具回执只影响清单需要重复展示多少内容。如果没有与当前计划一致的回执，首个请求按顺序补列其余待办。后续请求移除这条临时说明，按需提示当前待办。进度说明不写入 Root 历史。

例如，计划包含「检查仓库」和「准备评审意见」。Worker 在一次委派中完成两项后，Supervisor 可以登记两项完成。此时清单显示两项完成，Root 只有一份实际委派回执。[运行图回归](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlRecovery.test.ts)分别核对进度和执行次数。

实际委派的工单由运行时从状态读取。

例如，模型委派已确认的「核对 12 笔付款」时，可以只传执行补充。

```json
{
  "briefing": "按发票号核对，列出差异。"
}
```

没有补充时可传 `{}`。Root 历史和 checkpoint 保存模型发出的原生调用。后续模型请求沿用这条调用的参数，回执通过同一 `toolCallId` 与它配对。[委派与交接](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)

本地适配器测试通过模拟响应，检查从 A 的空参数委派推进到使用 A 回执的 B 委派。测试核对原参数、原生调用 ID、执行工单及回执。Mac mini 上的真实模型表现需另行验证。[适配器回归测试](../../../tests/agent-evals/src/supervisor-provider-replay.test.ts)

### 验收

- review 最后一项后模型自然回复：计划完成、一个最终主会话回复、Capability 不再执行。
- 创建计划、修订计划或验收后均能再次调用模型。仅 `delegate_capability` 产生 delegation。
- review 后继续执行、调整后执行、仍有 pending 任务时提问，均保持正确状态。
- 两种提交使用同一个工具。已接纳的来源决定交接与回执归属，停放的计划和待委派的独立项在各自边界保留。
- 多次工具调用的状态一致，原生调用配对、去重与暂停恢复保持有效。

### 消息归属

| 消息 | 可见范围 |
| --- | --- |
| 用户消息、主会话回复 | 原主会话 |
| Entry 路由调用、确认和错误回执 | `entry_routing` lane，Entry 可回看仍有用户请求的历史路由，Supervisor 和 Worker 不读取 |
| delegation 调用与结果 | 替代原来交给主会话的 Announce，作为主会话执行记录；来源 Capability 用 metadata 表示 |
| Worker 私有工具调用与回执 | 当前线程的 Worker 子图 |
| Supervisor 内部控制、确认及查询消息 | Supervisor 工作上下文，不因迁入 Root 就变成主会话消息 |

[查询器](../../../packages/pet-agent/src/agent/messages/query.ts)管理消息归属和时序。
[角色视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)统一选择 Root 历史。[Entry](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) 选择 `.main().entryRouting()`，将历史派发与结果呈现为[只读执行数据](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts)，保留本轮原生纠错反馈。

[Entry 路由节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)在写入调用和回执时就记录同一 lane 和 runId。
已绑定的路由工具报错后，Entry 若直接回答，Root 保留失败对，主会话只展示用户请求和回复。
重试后成功交接时，Root 只接收成功的路由对。未绑定工具的纠错反馈只用于当次重试。

Supervisor 分为[入口](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts)和[边界](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts)两个视图。
两阶段都选择 main 与本轮 `supervisor` lane，保留本轮提交、派发及回执。
首次派发前按 runId 追加最近至多四轮有配套控制步骤的执行示例，包括成功的提交、调整和验收。
旧的能力查询、失败尝试和私有文本不参加回放。回程及 `continue` 不选旧控制步骤。
在仍可见的历史中，与当前计划项关联的执行所在轮次使用原生调用对，其余旧派发只呈现结果数据。隐藏的工具调用仍占用其 ID。

[Capability](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts) 选择 main，单独传递本次 briefing。
Worker 与 Entry 共用历史派发的结果视图，旧 run 的完整调用对只显示带状态的 `previous_execution`，本轮已配对的派发及 Worker 自己的工具交互保留原生形式。
[子图](../../../packages/pet-agent/src/subagent/continuation.ts)依次拼接主历史视图、可复用的私有证据和本次 briefing，按相同顺序计算续跑预算。后续工具交互接在 briefing 之后。Toolkit、检查点和调用 ID 去重仍使用选中的原始记录。
Worker 的系统提示省去当前委派 ID、历史交付目录及查找说明。当前身份保留在 briefing 元数据和执行上下文中，历史交付随回执展示。
四个视图共用[选择诊断](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts)，每次选择记录工具协议过滤后可见的 Root 历史 ID、排除原因和转为数据的调用与结果 ID。临时上下文、工具循环新增消息及 Worker 私有历史不计入这个范围。字段见[上下文注入图](../../reference/runtime/context-injection-map.md#history-selected-for-each-role)。

[主会话压缩](../../../packages/pet-agent/src/agent/orchestrator/messageViews/retention.ts)保留最近的上下文，另为本轮最新委派回程及回复可能需要的附件保留完整调用对。附件按工作项取本轮最后一次实际执行。[回复附件](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts)只从本轮符合条件的交付中选取。
历史委派随普通主会话消息进入摘要，即使该项仍处于 `pending`。原始回执退出上下文不改变清单进度。跨轮登记完成不会重发旧附件。
一轮旧派发有任一记录退出主线时，整轮历史控制示例随之退出。私有 lane 不进入摘要。

每组调用与结果一起选入模型上下文。失败遗留的半组消息沿用
[工具协议安全过滤](../../../packages/pet-agent/src/agent/messages/protocol.ts)处理输入；
不删除原 checkpoint 事实、不补造成功结果，也不据此改变入口。

## 实现入口


[控制协议](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol.ts)、
[工作消息](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)、
[Supervisor agent](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)、
[Root 适配](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts)、
[Supervisor 委派工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)、
[Root 执行图](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)、
[状态定义](../../../packages/pet-agent/src/agent/orchestrator/state.ts)。

## LangChain 参考

2026-09-11 查阅的官方 TypeScript 文档与源码。以下是参考方法，不是本仓库已通过验证的证据；
上游源码链接为 main，接入时需核对安装版本。

| 参考 | 借鉴内容与边界 |
| --- | --- |
| [Handoffs：Multiple agent subgraphs](https://docs.langchain.com/oss/javascript/langchain/multi-agent/handoffs#multiple-agent-subgraphs) | 使用 `Command.PARENT` 和配对确认传递控制权；借鉴交接语义与上下文选择，不照搬其路由状态 |
| [Supervisor handoff.ts](https://github.com/langchain-ai/langgraphjs/blob/main/libs/langgraph-supervisor/src/handoff.ts) | `createHandoffBackMessages()` 由程序生成工具调用/结果，说明交接记录不必再经模型生成；该 helper 属内部用途，不直接依赖 |
| [Deep Agents subagents.ts](https://github.com/langchain-ai/deepagentsjs/blob/main/libs/deepagents/src/middleware/subagents.ts) | `task` 工具 invoke subagent 并用 ToolMessage 返回交付；借鉴结果边界，不照搬其工具内执行拓扑 |

官方交接确认只表示控制转移，不能当作我们的 Capability 执行结果。
没有现成组件直接完成本项目计划验收与单次委派请求的状态提交、执行快照校验；
在现有 Supervisor 边界适配即可，不引入整套 `createSupervisor` 或新的交接框架。

## 验证与范围

验证以下行为，不通过比较提示词字面文本来验收：

- 计划/验收记录配对。Supervisor 将选定的工作随一次原生调用交给 Root，结果使用同一个按 run 规范化的调用 ID。
- 新 run 重置 Supervisor 工作视图，但 Entry Answer 仍能参考业务状态和主会话结果；
  原生 interrupt 保留原身份、预算与调用现场。
- A 的交付满足 A、B 两项目标时，Supervisor 可登记两项完成。B 仍需执行时，可保留 B 的 ID 并委派。
- [仅剩摘要](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.test.ts)或[用户确认已完成](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.test.ts)时，Supervisor 可以登记进度。校验回执完整性仍由执行记录读取器负责。
- 新要求改变剩余工作时可以直接调用 `adjust_plan`。运行图测试检查保留或替换当前项后的身份，以及无效参数的配对错误回执和纠正后的调用。
- 同一工单补做或显式 `continue` 后，Worker 可读取仍属于该工单的工具回执；切换工单后使用独立状态。Worker 向 Root 返回本次委派的公开结果。
- 交接提交、执行前后 checkpoint、审核拒绝、暂停、取消、失败及无执行分支正确；
  不丢已提交进度、不重放已提交调用、不恢复旧授权。
- executor 的 briefing、Toolkit 生命周期、交付与验收分离、产物身份和原生流式输出保持正常；
  检查模型轮数、attempt 预算和图步数，避免额外路由耗尽递归限制。
- Capability 返回不改业务计划；缺失交付返回错误 ToolMessage 后可由 Supervisor 重试，
  当次失败按实际结果记录，授权与产物事实仍独立提交。
- 原生审批恢复时，Root 只执行与完整交接快照匹配的委派调用。缺少快照或调用身份不匹配时，Capability 不启动。

[工作消息测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.test.ts)
覆盖控制校验、单次委派配对和计划推进；
[生产图调用与恢复测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/handoff.test.ts)
使用真实 createAgent、Root 图与 Capability executor，覆盖显式执行后的直接交接、
原生 interrupt、执行前后 checkpoint、跨 run 的 Entry `continue` 和工作 lane 隔离。
脚本模型测试不等同于真实模型 eval；两者的验证结果分别记录。

真实模型 eval 使用合成任务和执行证据，不执行业务工具，关闭远程 tracing。
它验证调度语义，不替代 checkpoint、授权或副作用测试。提问用例按“不派发、不改计划”
验收，使用自然回复，允许提问前记录不改变计划的验收判断。

本文不设计并行调度、独立存储、快照采用协议或额外外部工具节点层。
已完成迁移清单、旧协议和阶段性测试结果不再内嵌，见
[历史版本](https://github.com/pinpawo/pinpawo-agent/blob/c6f55ee196f00849fe8b9565eaa5bb4aaa6444cf/docs/design/agent-runtime/run-scoped-supervisor-session.md)。

工具协议过滤维持模型请求中的工具调用与回执配对。子图历史由原生 checkpoint 保存。Toolkit Review 通过 LangGraph `task` 保存审核决策，审批恢复时沿用该决策。[Toolkit Review](../../../packages/pet-agent/src/agent/orchestrator/toolkitReviewMiddleware.ts)

下文是早期实现和验证记录。工具名、参数及真实模型评估结果对应各自记录的版本。当前约定见[工具职责](#工具职责)与[消息归属](#消息归属)。早期按回执限制验收、为未完成项保留历次交付的规则已废止。


## 回复与 Root 提交合并（2026-09-15 实施）

Supervisor 原生工具循环正常结束后，将最后一个无工具调用、非空的 AIMessage 作为主会话回复；保留其内容、消息身份与模型元数据，补齐时间并移除私有 lane。其余工作消息留在 Supervisor lane，只在本 run 内可见；下一个 run 的 prepare 会删除更早 run 的 Supervisor lane 消息，Entry continue 只沿用计划事实，不读旧工作记录。Root 一次提交计划和消息后直接 END；用户提问可以保留 pending 计划。

Supervisor 输出为空属于协议错误，直接失败，不重试也不生成兜底回复。每次 Supervisor 调用有自己的步数上限（`RUN_SUPERVISOR_RECURSION_LIMIT`，约 20 轮模型调用）；超限视为运行时停止，保留调用前的计划与披露并提交确定性提示。调用方传入更严的 `recursionLimit` 时仍以其为硬上限并抛错。

删除 answer 节点、回复扫描器和 RunSupervisorResult.reply 字段，不复制一份回复消息，也不增加 pending reply 状态。迭代预算停止由 runSupervisor 节点提交程序生成的状态消息后 END；真正异常保持 runTermination 失败通道。Entry 仍负责直答和新请求/继续计划的路由。

Host 继续隐藏 runSupervisor 原始模型流，从 root values 中识别当前 run 新提交的最终主会话 AIMessage，按消息 ID 去重。初始快照只建立历史基线，避免恢复时重发旧回复。message.delta 使用已提交的消息 ID，message.completed 延续同一身份；不通过回复文字判断 Supervisor 是否提交，不承诺逐 token 展示其私有模型输出。

不保留旧 answer checkpoint 的恢复入口。当前拓扑验证自然回复、保留 pending 的提问、执行交接、原生暂停恢复、预算停止及异常；已完成的 checkpoint 再次读取不重复执行模型或 Capability。

Entry 直接注册 ToolNode。路由调用 ID 按 run 与当前模型轮次命名，避免历史及错误重试中重复 provider ID 被 ToolNode 去重；工具获得完整注入状态，不再手工裁剪 ToolNode 输入。
Entry 始终提供 plan_request 与 continue，并向模型展示完整的当前计划状态，包括空计划。模型判断是否继续，continue 工具校验是否存在未完成任务；不在模型外按措辞强制路由，也不按计划状态隐藏工具。对讨论类追问，直接回答或交给 Supervisor 均可；无未完成计划时调用 continue 才是需要阻止的执行路径。

## Supervisor 单一委派交接（2026-09-14 实施草案）

本节及后续带日期的交接记录保留当时的接口和提示设计。当前约定见[工具职责](#工具职责)与[提示与动态上下文](#提示与动态上下文)。

此前三个计划/验收工具均可能立即派发，Root 因而保存 `{ control, execution }` 包装。
执行已从这些工具拆出后，该包装不再表示多种执行来源。本次将 `execute_current` 合并为
Supervisor 的 `delegate_capability`，由同一次模型工具调用交接 Root；不再生成第二次
同义的 Root 工具调用，不保留旧工具别名或旧 checkpoint 参数兼容。

模型调用参数为 `{ briefing }`。计划项以 objective 描述目标，完整说明仅在当前项即将执行时生成。Capability 与当前目标取自计划；delegationId 由本次工具调用确定，不再设置 initial/continue。
运行时保留已确定的 objective，模型只补充当前项的执行说明。

计划和验收工具仍返回事实供模型继续决策。delegate_capability 校验成功后结束本次
Supervisor 循环，Root 一次提交更新后的计划和该委派请求，再进入 Capability 节点。
不生成局部成功回执；实际执行结果使用同一条已规范化的工具调用 id 返回。
保留 run 范围的 id 规范化，避免不同 run 的模型 call id 复用碰撞。

执行快照只存于实际结果 ToolMessage 的 artifact，包含任务身份、能力、当时任务内容、
delegation 身份、执行模式与 briefing；执行正文只从此快照读取。主会话保留一组
请求/实际结果，调用保留模型给出的 `{ briefing }`，不向模型工具参数注入内部身份。原始模型调用 id 作为
来源关联保留。Root 接收 Supervisor 工具维护的最终计划，检查交接与当前任务、run 和调用身份一致，并拒绝重复交接；不重放决策序列。

执行历史读取与上下文压缩从实际结果 artifact 读取执行事实，暂停恢复由原生 checkpoint 管理，不能用现有计划反推旧任务。
Host 的 readCapabilityExecutions 读取实际已返回的执行；原生待执行调用结合当前计划投影活跃任务。
回归覆盖单次派发、错误自纠、验收、keep/replace、新 run、重复调用 id、篡改、
暂停恢复、压缩保留、Host 投影及 Studio 工作→反馈能力交接。旧协议 checkpoint 不迁移。

### 目标规划与执行时 briefing（2026-09-15）

计划项保存 `{ id, capability, objective, status }`。objective 只描述要达成的结果；
submit_plan / adjust_plan 不提前写所有任务的完整执行说明。
objective 同时是 TUI 计划面板的展示文本，写成一句任务标题式的短句（提示约 30 字）；
schema 以 120 字符为硬上限，超长时作为工具错误返回模型重写，不截断落库。
一个 Capability 能完整完成的工作放在同一个任务中，调查、执行、验证等内部步骤由执行方安排；
只有需要不同能力协作，或用户明确要求分开交付时才拆分。此原则由 Supervisor 提示词表达，不增加运行时合并或拦截逻辑。
Supervisor 在调用 delegate_capability 时，结合 Root 消息与已返回交付为当前项生成
briefing，运行时负责关联委派身份。
新增执行说明或复用结论无需重排计划。运行时只注入任务身份与 Capability；下一步要求与反馈由模型写入 briefing。

工具仍只有一份定义，Supervisor 的原始调用原样交给 Root ToolNode 执行；不增加参数
改写、中间提交状态或额外模型调用。执行快照的 task 保存当前 objective，briefing 保存
本次实际执行说明。当时的验收校验依赖实际返回结果。

早期实现曾在系统提示中列出当前 ID 和已有交付目录。2026-12-18 的[对照评测](../../../tests/agent-evals/src/worker-deliveries.md)后移除了该段。
Worker 可从选中的执行结果读取交付来源、目标与正文。

单次 Capability 的模型调用预算进入最后 10% 时（向上取整，最多 10 次，包含最后一次），
middleware 追加一次 `prepare` 通知；最终可用模型调用前再追加一次 `finalize` 通知，
原因标记为 `model_calls`。输入估算加输出/推理预留达到模型总窗口的 85% 时，复用同一机制，追加原因为
`context_window` 的 `finalize` 通知，立即要求下一次模型调用输出交接，不再允许工具操作。
上下文可能因一次工具返回突然增长，因此不沿用调用次数的十轮准备窗口。两种通知都提醒
subagent 整理已完成工作、关键证据和剩余事项并输出交接文本（[Issue #1056](https://github.com/pinpawo/pinpawo-agent/issues/1056)）。每条通知
都是配对的 `runtime_budget_status` AI tool call 和 ToolMessage，明确标示来源为运行时，
保存在子图消息中；它不是注册或执行的工具。后续只追加消息，不修改已有通知，通知本身
不能作为交付。system 消息和工具定义保持稳定；最终调用在协议支持时使用
`toolChoice: none`，并通过本地拦截防止模型仍返回工具调用。稳定前缀有利于支持该能力的
provider 复用缓存，但不保证实际命中。

85% 的分母是模型总窗口；输入触发线为
`max(1, floor(contextWindowTokens * 0.85) - generationReserveTokens)`，
不是扣除预留后再乘 85%。剩余 15% 总窗口留作新增消息、提醒及估算误差余量；
硬输入容量仍为 `contextWindowTokens - generationReserveTokens`。

上下文检查位于 `wrapModelCall`，覆盖 Review Respond 跳过 `beforeModel` 的路径。
估算计入实际请求的 system、工具定义和消息，并参考本次委派最近的 provider 输入用量及
后续消息增长；这不是精确的多模态 token 计数。Capability 不再通过摘要替换旧消息后继续
同一子图，而是在当前执行中整理交付后结束；已有消息及图像不因交接被删改。
如果估算已经达到可用输入容量，运行时停止，不发送过大的请求，也不伪造交付。
工具结果大小仍由 Toolkit 控制，Root 的主历史压缩保持原有职责。

非空交接文本按普通交付返回，`returned` 只说明有交付，不代表目标已经完成；Supervisor
仍需检查内容并决定验收、继续执行或调整计划。现有 `review_current` 使用
`completed: false` 时保留 pending，工具本身不触发执行；Supervisor 再生成新的 briefing，
通过正常 `delegate_capability` 再次委派同一计划项：task 与计划项身份不变，
新调用拥有新的 delegation ID 和调用预算。符合工单与隔离边界时，Worker 可获得上次完整配对的私有工具历史。
当时的实现为未完成项保留原始回执，并按最近一次有效交付校验验收。现行[保留规则](#消息归属)允许较早的交付随主会话压缩。
私有历史不可用或超预算时，Worker 仍能参考主会话中的可见结果和摘要。本次没有有效交接时，Root 仍返回
`missing_deliverable`。Supervisor 结合上下文判断是否完成，运行时不会自动重派。

旧 checkpoint 的 task 计划字段与空参数委派不做兼容迁移；切换新版本应新建会话。
正在运行的 Studio 保持旧构建完成本轮，避免热切换破坏旧计划。超时未返回的执行
不构成交付；恢复材料可由用户通过证据文件提供。本次改动不增加自动 timeout 重试。

验证覆盖目标与完整说明分离、原生工具参数交接、前置结果可见性、未配对结果过滤、
跨任务与跨 run 的交付引用，以及现有继续/验收/暂停行为。

## 移除控制消息重放（2026-09-15）

Supervisor 的 submit_plan、adjust_plan 和 review_current 各自通过原生 Command 更新
本次 createAgent 的 runSupervisorState，同时返回模型可读的计划事实。
失败不更新 state，参数及业务错误作为 ToolMessage 返回模型纠正。删除 toolSession、
messageOffset 和 controlTranscript；历史工具消息仅是上下文，不再作为状态变更日志重放。

各工具独立定义 schema，不使用 controlSchema 或按工具名分发的统一执行协议。
测试和 eval 的决策投影仅在 testing.ts 中复用工具 schema。

## 原生工具执行替代手工委派协议（2026-09-15）

Supervisor 与 Root 共享同一个 delegate_capability 工具对象。Supervisor 的 wrapToolCall
只通过 Command.PARENT 将本次计划和工作消息 交给 Root 的 capability
节点；该节点使用原生 ToolNode 调用该工具，框架负责 schema 校验和 ToolRuntime 注入。
工具从 Root state 读取任务与反馈，运行 Capability，并通过原生 Command 更新业务状态。
不再将执行输入编码到 AIMessage metadata，不再由 Root 解析自定义调用协议。

模型调用参数为 briefing；身份与当前目标通过 ToolRuntime.state 注入。实际执行输入作为完成后的
ToolMessage artifact 保存，用于验收、展示和历史审计，不作为下一次执行的输入协议。
尚未返回的调用由 Root 当前计划与原生待执行 ToolNode 表示。工作消息的 lane/run 标注
属于历史可见性；跨图控制权与调用配对由 LangGraph 负责。

### Root 直接注册 ToolNode

Root 的 capability 节点直接使用 `new ToolNode([delegateCapability], { handleToolErrors: false })`。
删除外围手动 invoke、lg_tool_call 输入拼装和 callbacks 覆盖。委派调用写入 Root 时按 run
规范化调用 ID，让原生 ToolNode 在完整历史中去重；参数与原模型消息保持不变，实际结果
使用同一个规范化 ID 配对。可纠正参数或业务错误由节点 errorHandler 返回错误 ToolMessage
并进入 Supervisor；其他异常继续走 Root 终止路径，原生 interrupt 由框架恢复。

## 合并 #821 后的遗留清理

Root 的 Supervisor 节点只消费自然结束的状态与消息；执行交接仅通过原生 Command.PARENT。
删除按 runner 返回的 tool call 再次决定 Capability 路由的分支，以及对受信任结果的重复
reply、披露和消息 lane 校验。测试 runner 通过脚本模型驱动真实 createAgent 工具与交接，
不再把测试中直接计算的状态作为另一条执行路径提交给 Root。

删除 DelegationAnnounceMessage、版本解析和模型边界投影。主线交付只使用实际
AI tool call / ToolMessage 配对与结果 artifact；Host 展示和压缩直接读取这些消息。
静态测试数据使用 native Capability result fixture，进入主线时补齐请求/结果对。
旧 checkpoint 的 runRuntimeFailure、checkpoint_incompatible 分支和 afterPrepare 路由一并删除。
普通运行错误、取消和原生 interrupt 继续沿现有 LangGraph 生命周期处理。

### objective / briefing 验证记录（2026-09-15）

新增 `briefing-reuses-delivery` 场景：配置复核已经交付，下一项只有写回看板目标。
最终仅 briefing 参数的版本在 Qwen 3.8 Max 单次真实评估中通过（10.1 秒）：
review_current → delegate_capability，零 adjust_plan，调用参数仅有 briefing。
当时的运行时回归测试验证了目录的跨 run 提取、无效或未配对结果的排除，以及 ToolMessage 中的交付正文。
这是受控场景证据，不能替代 Studio 长任务端到端完成或证明 timeout 已解决。
