# Root、Supervisor 与 Capability 的状态与交接

**已接入运行图的工作设计稿，待评审。** 本文说明一份当前清单如何与会话、执行记录和 Worker 子图协作。[上一版设计及早期实验记录](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/docs/design/agent-runtime/run-scoped-supervisor-session.md)对应双队列时期。

## 入口与当前工作

每轮结束时，Root 保存 Supervisor 最后一次提交的清单，供本轮回执、附件和进度展示使用。下一轮收到新输入时，[prepare](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts) 在压缩和 Entry 读取快照前逐项清理。只保留 `pending` 及其原 ID，包括阶段性交付、等待确认和已交付但尚未登记完成的工单。没有待办时，清空清单、所属轮次和 ID 前缀。历史交付仍可通过主消息或压缩摘要复用。Worker 回程和审批恢复不经过这一步。

[Entry Answer](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)根据主对话、最新用户输入和当前清单决定直接回答、询问，或把工作交给 Supervisor。清单投影省去被移除的项目和内部 ID。

| Entry 工具 | 工作状态 | 目标 |
| --- | --- | --- |
| `plan_request` | Supervisor 参考待办重新规划，保留适用项、移除失效项、按需新增 | 使用 Entry 解析的本轮目标 |
| `delegate_once` | 有待办时可以在原清单上插单或调整工作，无待办时从空清单开始 | 使用本次请求的目标 |
| `continue` | 采用仍有待办的清单，沿用已有工作项身份 | 默认根据用户输入、主历史和待办理解本轮请求。用户调整范围时 Entry 可明确提交新目标 |

三种路由共享同一个 Supervisor 和同一套工具。一次交接可以扩展为多项工作。已有待办时，成功的 `plan_request` 在[首次交接](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/input.ts)提示 Supervisor 复核旧项，可用同一次 `update_plan` 提交变更。临时请求没涉及某个待办时，该项仍可继续。Root 只保存一份清单，不另设跨轮计划目标，也不自动切回旧目标。

## 状态和工具

[Root 状态](../../../packages/pet-agent/src/agent/orchestrator/state.ts)中的 `runSupervisorState` 持有当前清单。`runId` 记录采用清单的轮次。`plan` 是唯一的工作项数组，工作项持有 ID、能力、简短目标和状态。沿用清单时保留 `idPrefix`，裁剪过的清单通过 `nextSerial` 保留下一可分配序号。新清单[根据本轮 ID 生成前缀](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state.ts)，避免同一能力的新工单读取旧 Worker 的私有历史。被移除项只留在本轮快照中，模型和 Host 的清单都不展示它们。

每次 [Supervisor 调用](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)从这份快照恢复 [WorkQueue](work-queue.md)。模型结合对话、压缩摘要、本轮输入与本轮可选的目标消息理解当前请求。临时上下文提供调用提示、能力路由和已披露的文档，每次请求末尾带最新可见清单。清单和工具回执不额外注入整体目标。临时视图不会写回主消息。

| 模型工具 | 影响 |
| --- | --- |
| `capability_details` | 读取能力说明，同轮已披露的说明可复用 |
| `list_work` | 按创建顺序返回可见项 |
| `update_plan` | 在一次原子变更内增、改、删待办或勾选完成，可同时处理多项 |
| `delegate_capability` | 指定待办的确切 ID，可附带执行说明。由 Root 按原调用执行并返回实际结果 |
| [`query_agent_messages`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts) | 交付后按需查看 Worker 阶段性记录及同批工具调用与返回。只读，不产生新的执行，也不查询外部实时状态 |

没有默认的派工对象。交付可以同时满足多个待办，用户也可以自行完成其中一项。Supervisor 根据完整上下文判断，能直接回答、补做、修订清单或询问用户。勾选完成只登记进度，无需引用某条回执。工具返回本身也不改变工作项的完成状态。

## 提交、执行与恢复

Supervisor 自行判断哪些工作独立、哪些需要等待上游结果或避免资源冲突。可以逐项委派，也可以在一条模型回复中多次调用 `delegate_capability`。[控制中间件](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)在执行前校验整批的参数、待办 ID、能力与剩余预算。重复选择同一待办、混合查询和派工、将更新与其他操作同发时，整批均未执行，模型收到纠错反馈。只读查询仍可同批，一次 `update_plan` 仍可提交多项修改。

1. [交接工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)通过一次 `Command.PARENT` 将原生调用、当前清单和披露状态交给 Root。单次派工直接携带 `runPendingDelegation`。多次派工从同一清单快照按 ID 选择工作项，每个 LangGraph `Send` 分支各自携带 `runId`、`toolCallId`、`item` 和 `briefing`。Supervisor 正常答复时也提交清单。
2. 各分支共享派发前的历史，使用同一个 [capability 节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWorkTool.ts)。Root 核对请求来源、轮次、调用 ID、工作项 ID 和 briefing，按执行时的能力目录与授权执行。[委派 ID](../../../packages/pet-agent/src/agent/orchestrator/runtime/delegationHandoff.ts)由轮次、派发前已有的执行计数和调用 ID 共同确定。审批恢复沿用原 ID，旧派发退出主会话后复用调用 ID 也能区分新旧委派。同一等待点的待审操作合并为一个表单。全部同意后按原生中断 ID 一次恢复，同一授权版本的新增授权在返回时合并。任一项拒绝时，拒绝项记为拒绝，其余待审项取消，整批待审操作都不执行。Root 汇报已完成的交付和本批未执行的操作，结束本轮。
3. 结果按同一个调用 ID 配对，交接字段在结算时清空。回执记录实际工作项、执行身份、具体任务、briefing 与交付。能力已不可用时，Root 给出配对错误和工作项 ID。模型根据可用信息决定如何继续。重试可沿用工作项 ID，每次真实委派使用新的执行身份。
4. 运行预算耗尽时，Supervisor 仍可阅读最后的回执、更新进度并答复用户，新的派工会被拒绝。Supervisor 自己的工具循环达到上限时，保留已成功的清单修改。下一轮可以继续当前工作。

### 中断时的分支交付

[并行派发](../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts)为每个分支写入一对请求和真实回执。两条消息保留原始工具调用 ID 以便配对。请求消息 ID 由轮次和调用 ID 确定，回执消息 ID 由轮次和 LangGraph 的 `executionInfo.taskId` 确定。每一对都可以独立进入上下文，不必为未结束的分支补写结果。执行预算按派发项数计算，所有分支汇合后只触发一次 Supervisor 回程。

[Root 图入口](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)使用 [LangGraph 的公开状态快照](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)。分支尚未全部汇合时，`getState().values.messages` 已可包含完成分支的交付。交付和审批分别处理。

- 正常审批使用一次 `Command({ resume, update })` 回送整张表单并记录本轮已答的问题。LangGraph 复用已完成分支。Root 按轮次、任务、原生中断 ID 和完整问题内容识别已答项，同 ID 的新问题仍可出现。详见[审批设计](interrupt.md)与[重启复测](../../../tests/agent-evals/src/review-runtime/answer-filters.md)。未知中断由[存储边界校验](../../../packages/pet-agent/src/runtime/validateCheckpointInterrupts.ts)拦截。
- 用户主动停止时，Host 等原执行退出。取消待审批表单也走相同的 `endRun`。Root 通过一次状态更新保留已完成分支的写入，清空待执行节点与 `runPendingDelegation`，移除末尾未配对的委派请求。没有恢复旧委派，也不会为了收尾再调用模型或工具。
- 用户说“继续”或改变目标时，由 Entry 开启新一轮。Supervisor 看到当前清单和已返回的交付，自行决定是否再派工。同一工单的 Worker 仍按原作用域读取私有历史。
- 如果进程在收尾前退出，下一次新输入到达时，Root 先检查是否留有未结束的委派。没有待审批项时，复用同一次原生状态更新提交已完成分支，再把用户消息交给图。新输入无需拼接旧消息。仍有审批时，Host 等待表单答复。详见 [FileSaver 异常退出对照](../../../tests/agent-evals/src/review-runtime/continuity.md#收尾前进程退出)。

外部工具已经产生副作用而 Worker 回执尚未保存时，检查点无法证明交付。重要写操作仍需工具侧提供幂等或查证能力。已交付也不等于自动勾选完成。

[Host](../../../services/host/src/conversation/currentPlanProjection.ts)从清单展示待办和已完成项。与在途或已执行工单的 ID、能力、目标相符的待办可显示为活动项。附件来自本轮每个工作项最后一次实际执行的交付，且清单仍有 ID、能力和目标都匹配的项目。原地改派不会带上旧任务的文件，跨轮确认完成也不会重发旧附件。

<a id="worker-work-item-context"></a>

### Worker 的工单上下文

Entry 成功交接时，将 `plan_request.goal`、`delegate_once.objective` 或显式的 `continue.goal` 写成一条独立的 `goal` 消息，放在对应路由回执之后。裸 `continue({})`、直接回复和失败的路由都不写目标。用户的话保留在主对话中。清单、待执行的委派和执行回执都无需保存整体目标副本。

Worker 按原顺序看到所有保留的目标。每条都标明来源为 Entry 以及是否来自本轮，作为只读背景。当前工单的 `task` 和 `briefing` 单独交给 Worker 一次。即使最近目标来自一次临时插单，模型仍需结合用户最新消息和工单判断此次执行范围。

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

模型依次收到主会话视图、可用的私有历史、本次 briefing 和本次工具交互。
首次模型响应和本次结算基线一起保存，
Root 收到本次的公开输出、用量、交付和单独发布的阶段性记录。审批恢复由 LangGraph 接回原委派，沿用相同的作用域
和基线。每次恢复都重新核对工作目录和授权版本。只有与原委派归属一致时，新写入的消息才带有可发布的归属标记。
交付时逐批核对进度说明和全部回执。即使[中途切换后又切回](../../../tests/agent-evals/src/evidence-lane/resume.test.ts)，归属不明或混合的批次也不会发布。正常交付和 Worker 私有历史不受影响。
本地 Host 使用的 `FileSaver` 保留每个作用域的最新状态。

### 阶段性交付与同单续办

Worker 接近预算临界点时，用仍然完整的执行上下文交付。Supervisor 根据主线中的实际结果决定是否再委派、调整目标或答复用户。若单次工具返回直接超过可用预算，这次委派可能只有 `missing_deliverable`，已经写入子图的工具结果仍可供同单续办。

同一工单收到新委派时，LangChain 的 `beforeAgent` 检查私有历史能否与主线、当前 briefing、系统提示和工具定义一起放入新请求。能放下且工具调用 ID 无冲突时直接使用。否则在输入仍有余量时，Worker 用[私有摘要](../../../packages/pet-agent/src/subagent/workerSummary.ts)保留此前委派的工作事实、判断依据、未决事项和已有产出物引用。超大返回按顺序分段处理。当前任务由最新 briefing 给出。

后续读取从最近一份有效摘要开始，带上此后新增的工作记录。原始记录仍留在子图。摘要失败或被截断时，在可用空间内向当前 Worker 标明历史缺口，下次委派仍可从原记录重试。没有续派就没有私有压缩，工具回合和审批恢复也不会触发另一次压缩。设计见 [#1183](https://github.com/pinpawo/pinpawo-agent/issues/1183)。

### 消息归属

| 消息 | 可见范围 |
| --- | --- |
| 用户消息、主会话回复 | 原主会话 |
| Entry 路由调用、确认和错误回执 | `entry_routing` lane，Entry 只看本轮纠错，Supervisor 和 Worker 不读取 |
| Entry 明确交接的目标 | `goal` lane，Entry 不读取，Supervisor 取最近一条，Worker 读取全部保留目标 |
| delegation 调用与结果 | 主会话执行记录，来源 Capability 用 metadata 表示 |
| Worker 私有工具调用和回执 | 完整历史保存在工单的 Worker 子图 |
| Worker 随交付发布的阶段性记录 | Root 的 `evidence` lane。Supervisor 按需查询，其他角色的默认视图不读取 |
| Worker 私有摘要、内部推理和附件正文 | 执行记录查询不返回这些内容 |
| Supervisor 内部控制、确认及查询消息 | Supervisor 工作上下文，不因迁入 Root 就变成主会话消息 |

[交付时的投影](../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerProgress.ts)只处理本次委派。有正文的 AIMessage 如果同时发起工具调用，就把这段话、该批调用和配齐的 ToolMessage 文本结果放在一起，保留工具返回的错误状态。阶段性发言可能是判断或下一步打算，不能单独证明操作成功。无正文的调用不发布，也不补录末次调用。没有交付或没有符合条件的记录就不写入。

[查询工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts)通过 `queryAgentMessages` 选择已经发布的记录，按委派分组。只有同一会话、工作目录和授权配置下，仍在当前清单、目标和能力匹配且能力仍可用的工单可查。本轮同工单最近一次执行对应的记录标为 `current`，其他记录标为 `previous`。Supervisor 自己决定是否查询、直接答复或续派。空结果无法证明某个操作从未发生。

Supervisor [组装模型请求](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)时会估算包括系统提示、工具定义和查询结果的输入量。估算超过模型窗口扣除生成预留后的容量时，先把较早的查询正文替换为带原调用 ID 的超限提示。交付和 Worker 原始记录不变。是否改用简略查询、按委派查询或直接答复仍由模型决定。

Supervisor 工作历史只保留查询的简短回执。已发布的记录随 Root 状态持久化，可以跨委派、压缩和重启查询。工具参数和返回正文仍可能包含敏感信息，Root 状态及调试 trace 需要按私有数据处理。

[查询器](../../../packages/pet-agent/src/agent/messages/query.ts)管理消息归属和时序。
[角色视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)统一选择 Root 历史。[Entry](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) 选择 `.main().entryRouting(runId)`，将历史派发与结果呈现为[只读执行数据](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts)，保留本轮原生纠错反馈。

[Entry 路由节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)在写入调用和回执时就记录同一 lane 和 runId。
已绑定的路由工具报错后，Entry 若直接回答，Root 保留失败对，主会话只展示用户请求和回复。
重试后成功交接时，Root 只接收成功的路由对。未绑定工具的纠错反馈只用于当次重试。

Supervisor 分为[入口](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts)和[边界](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts)两个视图。
两阶段都选择 main、本轮 `supervisor` lane 和 `.goals({ runId })`，保留本轮提交、派发及回执。裸 `continue({})` 没有本轮目标消息，Supervisor 不会把最后一次临时请求当作继续目标。
首次派发前按 runId 追加最近至多四轮有配套控制步骤的执行示例，包括成功的清单变更。
旧的能力查询、失败尝试和私有文本不参加回放。回程及 `continue` 不选旧控制步骤。
在仍可见的历史中，与当前计划项关联的执行所在轮次使用原生调用对，其余旧派发只呈现结果数据。隐藏的工具调用仍占用其 ID。

[Capability](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts) 的模型视图选择 `.main().goals('all')`，单独传递本次 briefing。Toolkit 和 Worker 的检查点仍只接收原始主历史及工单输入。
Worker 与 Entry 共用历史派发的结果视图，旧 run 的完整调用对只显示带状态的 `previous_execution`，本轮已配对的派发及 Worker 自己的工具交互保留原生形式。
[子图](../../../packages/pet-agent/src/subagent/continuation.ts)依次拼接主历史视图、可复用的私有证据和本次 briefing，按相同顺序计算续跑预算。后续工具交互接在 briefing 之后。Toolkit、检查点和调用 ID 去重仍使用选中的原始记录。
Worker 的系统提示省去当前委派 ID、历史交付目录及查找说明。当前身份保留在 briefing 元数据和执行上下文中，历史交付随回执展示。
四个视图共用[选择诊断](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts)，每次选择记录工具协议过滤后可见的 Root 历史 ID、排除原因和转为数据的调用与结果 ID。临时上下文、工具循环新增消息及 Worker 私有历史不计入这个范围。字段见[上下文注入图](../../reference/runtime/context-injection-map.md#history-selected-for-each-role)。

[主会话压缩](../../../packages/pet-agent/src/agent/orchestrator/messageViews/retention.ts)保留最近的上下文，另为本轮最新委派回程及回复可能需要的附件保留完整调用对。附件按工作项取本轮最后一次实际执行。[回复附件](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts)只从本轮符合条件的交付中选取。
历史委派随普通主会话消息进入摘要，即使该项仍处于 `pending`。[摘要提示](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.ts)要求保留未完成工作适用的约束、等待确认的事项和续办所需的结果及编号。摘要仍可能遗漏事实。原始回执退出上下文不改变清单进度。跨轮登记完成不会重发旧附件。
一轮旧派发有任一记录退出主线时，整轮历史控制示例随之退出。私有 lane 不进入摘要。当前保留规则会留下目标消息，长会话中的目标数量可能持续增长，增加 Worker 的输入开销。

每组调用与结果一起选入模型上下文。失败遗留的半组消息沿用
[工具协议安全过滤](../../../packages/pet-agent/src/agent/messages/protocol.ts)处理输入，
不删除原 checkpoint 事实、不补造成功结果，也不据此改变入口。

## 实现入口


[控制协议](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol.ts)、
[工作消息](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)、
[Supervisor agent](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)、
[Root 适配](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts)、
[Supervisor 委派工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)、
[Root 执行图](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)、
[状态定义](../../../packages/pet-agent/src/agent/orchestrator/state.ts)。


## 验证

- [目标视图与交付评测](../../../tests/agent-evals/src/goal-lane/writing/README.md)覆盖多轮继续、插单、换目标及摘要中遗漏早期背景的情况。
- [Root 交接与恢复测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/handoff.test.ts)覆盖审批、重启、重试与不同工单的 Worker 隔离。
- [清单和预算测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workQueues.test.ts)覆盖非首项派工、预算耗尽、审批拒绝、取消和能力不可用。
- [真实 Root 图的模型对照](../../../tests/agent-evals/src/queue-root.md)记录相同输入下的副作用、回复和跨轮恢复，包括失败样本与实验边界。
- [并行委派对照](../../../tests/agent-evals/src/parallel.md)覆盖真实 Worker 并行、依赖、审批与中断。[Host 恢复测试](../../../services/host/src/agent/parallelReview.test.ts)另用文件检查点验证整批审批及中断重开。[停止与继续评测](../../../tests/agent-evals/src/review-runtime/continuity.md)覆盖同工单再委派、私有上下文和改目标。
