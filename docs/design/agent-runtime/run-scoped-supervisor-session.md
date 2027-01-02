# Root、Supervisor 与 Capability 的状态与交接

**已接入运行图的工作设计稿，待评审。** 本文说明一份当前清单如何与会话、执行记录和 Worker 子图协作。[上一版设计及早期实验记录](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/docs/design/agent-runtime/run-scoped-supervisor-session.md)对应双队列时期。

## 入口与当前工作

每轮结束时，Root 保存 Supervisor 最后一次提交的清单，供本轮回执、附件和进度展示使用。下一轮收到新输入时，[prepare](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts) 在压缩和 Entry 读取快照前逐项清理。只保留 `pending` 及其原 ID，包括阶段性交付、等待确认和已交付但尚未登记完成的工单。没有待办时，清空清单、所属轮次和 ID 前缀。历史交付可以从主消息、压缩摘要或按需查询的交付记录中复用。Worker 回程和审批恢复不经过这一步。

[Entry Answer](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)根据主对话、最新用户输入和当前清单决定直接回答、询问，或把工作交给 Supervisor。清单投影省去被移除的项目和内部 ID。

| Entry 工具 | 工作状态 | 目标 |
| --- | --- | --- |
| `plan_request` | Supervisor 参考待办重新规划，保留适用项、移除失效项、按需新增 | 使用 Entry 解析的本轮目标 |
| `delegate_once` | 有待办时可以在原清单上插单或调整工作，无待办时从空清单开始 | 使用本次请求的目标 |
| `continue` | 采用仍有待办的清单，沿用已有工作项身份 | 默认根据用户输入、主历史和待办理解本轮请求。用户调整范围时 Entry 可明确提交新目标 |

三种路由共享同一个 Supervisor 和同一套工具。一次交接可以扩展为多项工作。已有待办时，成功的 `plan_request` 在[首次交接](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/input.ts)提示 Supervisor 复核旧项，可用同一次 `update_plan` 提交变更。临时请求没涉及某个待办时，该项仍可继续。Root 只保存一份清单，不另设跨轮计划目标，也不自动切回旧目标。

## 状态和工具

[Root](../../../packages/pet-agent/src/agent/orchestrator/state.ts) 和 Supervisor 都用 `workQueue` 保存同一种清单快照。`workQueue.items` 中每项包含 ID、能力、简短目标和状态。Root 用 `runId` 表示当前请求所属轮次，用 `workQueueRunId` 记录最近采用清单的轮次。新请求可以看到上轮待办。Entry 选择 `continue` 时只更新归属，其他路由在 Supervisor 向 Root 提交清单时更新归属。Entry 直接答复时，待办仍归原轮次。

沿用清单时保留 `idPrefix`，裁剪过的清单通过 `nextSerial` 保留下一可分配序号。新清单[根据本轮 ID 生成前缀](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state.ts)，避免同一能力的新工单读取旧 Worker 的私有历史。被移除项只留在本轮快照中，模型和 Host 的清单都不展示它们。

每次 [Supervisor 调用](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)从这份快照恢复 [WorkQueue](work-queue.md)。模型结合对话、压缩摘要、本轮输入与本轮可选的目标消息理解当前请求。临时上下文提供调用提示、能力路由和已披露的文档。即使刚收到相同的 `update_plan` 回执，每次模型请求末尾仍用一条临时 `HumanMessage` 展示最新可见清单。清单和工具回执不额外注入整体目标。临时视图不会写回主消息。末尾消息的呈现方式留待 [#1207](https://github.com/pinpawo/pinpawo-agent/issues/1207) 下一阶段讨论。

| 模型工具 | 影响 |
| --- | --- |
| `capability_details` | 读取能力说明，同轮已披露的说明可复用 |
| `list_work` | 按创建顺序返回可见项 |
| `update_plan` | 在一次原子变更内增、改、删待办或勾选完成，可同时处理多项 |
| `delegate_capability` | 指定待办的确切 ID，可附带执行说明。由 Root 按原调用执行并返回实际结果 |
| [`query_agent_messages`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts) | 当前视图缺少所需事实时，可查找直读轮次以外的历史交付和 Worker 阶段性记录。只读，不产生新的执行，也不查询外部实时状态 |

没有默认的派工对象。交付可以同时满足多个待办，用户也可以自行完成其中一项。Supervisor 根据完整上下文判断，能直接回答、补做、修订清单或询问用户。勾选完成只登记进度，无需引用某条回执。工具返回本身也不改变工作项的完成状态。

## 提交、执行与恢复

Supervisor 使用 LangChain 的 `createAgent` 执行工具。[模型调用层](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.ts)保留模型返回的有效工具调用 ID，允许新决策复用过去的 ID。[单批校验](../../../packages/pet-agent/src/agent/orchestrator/toolCallProtocol.ts)在同一条回复中补齐缺号、合并同号同参的重复调用，并拒绝同号对应不同工具或参数的冲突。

Supervisor 自行判断哪些工作独立、哪些需要等待上游结果或避免资源冲突。可以逐项委派，也可以在一条模型回复中多次调用 `delegate_capability`。[控制中间件](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)在执行前校验整批的参数、待办 ID、能力与剩余预算。重复选择同一待办、混合查询和派工、将更新与其他操作同发时，整批均未执行，模型收到纠错反馈。只读查询仍可同批，一次 `update_plan` 仍可提交多项修改。

1. [交接工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)通过一次 `Command.PARENT` 将原生调用、当前清单和披露状态交给 Root。单次派工直接携带 `runPendingDelegation`。多次派工从同一清单快照按 ID 选择工作项，每个 LangGraph `Send` 分支各自携带 `runId`、`toolCallId`、`item` 和 `briefing`。Supervisor 正常答复时也提交清单。
2. 单次派工直达 Root 的 [`capability` 节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)，并行时各个 `Send` 分支共享派发前的历史，进入同一节点。节点核对原生请求的来源、轮次、调用 ID、工作项 ID 和 briefing，按执行时的能力目录与授权[直接执行已选工单](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWork.ts)。Root 无需再次调用 `delegate_capability`。[委派 ID](../../../packages/pet-agent/src/agent/orchestrator/runtime/delegationHandoff.ts)由轮次、派发前已有的执行计数和调用 ID 共同确定。审批恢复沿用原 ID，旧派发退出主会话后复用调用 ID 也能区分新旧委派。同一等待点的待审操作合并为一个表单。整表校验后按原生中断 ID 一次恢复，批准项独立执行，同一授权版本的新增授权在返回时合并。拒绝或新指引只回到对应工具调用。Worker 可以在剩余预算内报告已有成果，由 Root 将回执交给 Supervisor。
3. [Root 读取委派历史](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)时，只将请求与紧随其后的主线回执配对，并核对轮次、工具名和原始调用 ID。同一轮重试时，未完成的请求不会借用之前的同号回执。交接字段在结算时清空。回执记录实际工作项、执行身份、具体任务、briefing 与交付。能力已不可用时，Root 给出配对错误和工作项 ID。模型根据可用信息决定如何继续。重试可沿用工作项 ID，每次真实委派使用新的执行身份。
4. 运行预算耗尽时，Supervisor 仍可阅读最后的回执、更新进度并答复用户，新的派工会被拒绝。Supervisor 自己的工具循环达到上限时，保留已成功的清单修改。下一轮可以继续当前工作。

### 中断时的分支交付

[并行派发](../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts)为每个分支写入一对请求和真实回执。两条消息保留原始工具调用 ID。分支请求的 `message.id` 由本次委派的 `delegationId` 派生。中断恢复沿用同一消息 ID，后续批次复用调用号时仍会追加新请求。执行回执保留构造时的消息 ID，缺少 ID 的回执才按轮次和 LangGraph 的 `executionInfo.taskId` 补齐。每一对都可以独立进入上下文，不必为未结束的分支补写结果。执行预算按派发项数计算，所有分支汇合后只触发一次 Supervisor 回程。

[Root 图入口](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)使用 [LangGraph 的公开状态快照](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)。分支尚未全部汇合时，`getState().values.messages` 已可包含完成分支的交付。交付和审批分别处理。

- 正常审批使用一次 `Command({ resume, update })` 回送整张表单并记录本轮已答的问题。LangGraph 复用已完成分支。Root 按轮次、任务、原生中断 ID 和完整问题内容识别已答项，同 ID 的新问题仍可出现。详见[审批设计](interrupt.md)与[重启复测](../../../tests/agent-evals/src/review-runtime/answer-filters.md)。未知中断由[存储边界校验](../../../packages/pet-agent/src/runtime/validateCheckpointInterrupts.ts)拦截。
- 用户主动停止时，Host 等原执行退出。等待审批时，用户对当前表单发出 Stop 也走相同的 `endRun`。Root 通过一次状态更新保留已完成分支的写入，清空待执行节点与 `runPendingDelegation`，移除末尾未配对的委派请求。没有恢复旧委派，也不会为了收尾再调用模型或工具。
- 用户说“继续”或改变目标时，由 Entry 开启新一轮。Supervisor 看到当前清单和已返回的交付，自行决定是否再派工。同一工单的 Worker 仍按原作用域读取私有历史。
- 如果进程在收尾前退出，下一次新输入到达时，Root 先检查是否留有未结束的委派。没有待审批项时，复用同一次原生状态更新提交已完成分支，再把用户消息交给图。新输入无需拼接旧消息。仍有审批时，Host 等待表单答复。详见 [FileSaver 异常退出对照](../../../tests/agent-evals/src/review-runtime/continuity.md#收尾前进程退出)。

外部工具已经产生副作用而 Worker 回执尚未保存时，检查点无法证明交付。重要写操作仍需工具侧提供幂等或查证能力。已交付也不等于自动勾选完成。

[Host](../../../services/host/src/conversation/currentPlanProjection.ts)展示清单中的最新目标。待办的工单 ID 和能力与在途委派或已有执行记录一致时，界面显示为活动项。修改目标描述不重置活动状态。

[回复附件](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts)只取本轮每个工单最后一次实际执行的文件引用。本轮采用的清单中须仍有相同 ID 和能力的待办或已完成项。仅修改目标描述不影响附件选择。正常返回时，即使没有最终文本也可带回文件。若最后一次执行因保护机制停止，或只做复核、未再发布文件，都不会回退到更早的附件。跨轮确认完成也不会重发旧附件。

<a id="worker-work-item-context"></a>

### Worker 的工单上下文

Entry 成功交接时，将 `plan_request.goal`、`delegate_once.objective` 或显式的 `continue.goal` 写成一条独立的 `goal` 消息，放在对应路由回执之后。裸 `continue({})`、直接回复和失败的路由都不写目标。用户的话保留在主对话中。清单、待执行的委派和执行回执都无需保存整体目标副本。

Worker 按原顺序看到所有保留的目标。每条都标明来源为 Entry 以及是否来自本轮，作为只读背景。当前工单的 `task` 和 `briefing` 单独交给 Worker 一次。即使最近目标来自一次临时插单，模型仍需结合用户最新消息和工单判断此次执行范围。

Host 为 Root 会话提供 LangGraph checkpointer 和线程 ID，具体 saver 由 Host 选择。
仓库里的测试和评测可以用 `MemorySaver` 创建独立会话。独立的 Subagent 可直接运行一次。

同一会话线程中，[`selectWorkerTask`](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWork.ts)按工单 ID、能力、工作目录和 Toolkit 授权版本确定 Worker 任务名，并保存审批范围。Root 在恢复时核对审批范围，再由 `task(selected.name)` 执行 Worker。Supervisor 再次委派同一范围内的工单时，新的 Worker 可读取该子图保留的私有消息和摘要。即使使用同一能力，不同工单也不共享这些记录。

每次委派都有独立的 `delegationId`。[Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts) 用 `getState` 读取该子图的最新检查点。每次新委派只准备一次消息视图、[Toolkit 执行状态](../toolkits/execution-state.md)和模型调用计数。

- 首次委派没有旧检查点，直接用准备好的输入调用子图。
- 再次委派时，Worker 指定上次的检查点 ID，用 `updateState(config, fresh, START)` 建立分支，再用返回的分支 ID 调用 `invoke(null, branchConfig)`。旧分支的原始记录保留在先前的快照中。
- 审批恢复沿用原委派的分支、消息、Toolkit 字段和调用计数。恢复时不再分支或重新生成摘要。

新委派只从同一工单的旧分支按能力 lane [选取私有历史](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)，跳过旧的历史缺口提示、预算通知和停止消息。摘要成功后，新分支保留摘要和后续记录，原件仍在旧快照中。

Worker 用 `Overwrite` 直接初始化分支消息，保留输入消息的归属。主会话输入和 briefing 不带 Worker lane。此后，[消息 reducer](../../../packages/pet-agent/src/agent/messages/worker.ts) 给新增消息标记本次委派的 `lane`、`runId` 和 `delegationId`，替换消息沿用原归属。交付和用量按本次委派的完整作用域结算。

恢复时，[审批中间件](../../../packages/pet-agent/src/agent/orchestrator/toolkitReviewMiddleware.ts)复核待执行的操作。例如[工作目录从 A 切到 B 再切回 A](../../../tests/agent-evals/src/evidence-lane/resume.test.ts)时，两次跨目录批准的操作都收到 `policy_block`。Worker 仍可交付，Supervisor 可以回查与 Note 配对的拦截回执。同一委派的历史结果可能来自不同目录，不能据此推断当前目录的状态。

### 阶段性交付与同单续办

[Worker](../../../packages/pet-agent/src/subagent/createSubagent.ts) 自然结束时，执行状态为 `returned`，主线工具回执为 `success`。文本交付只看本次委派新增的最后一条消息。若末条是含非空公开文本、无工具调用且无停止标记的 AI 消息，就以该文本交付。没有新增消息或末条不符合条件时，`delivery` 为 `null`，不回退到更早的回复。

Worker 在预算允许的最后一次模型调用仍可阶段性交付。若下一次调用触发[步数或上下文保护](../../reference/runtime/guards.md#stop-semantics)，执行状态为 `stopped`，主线工具回执为 `error`，`stopReason` 记录具体原因，`delivery` 为 `null`。已写入子图的执行记录仍可供同单续办。Supervisor 结合实际结果和已发布的执行记录决定是否再委派、调整目标或答复用户。

[准备新委派](../../../packages/pet-agent/src/subagent/workerHistory.ts)时，Worker 估算私有历史、主会话视图、当前 briefing、系统提示和工具定义的总长度。预算内直接带入历史。若加入历史会达到交接阈值，而其余输入仍有余量，Worker 可生成[私有摘要](../../../packages/pet-agent/src/subagent/workerSummary.ts)。超大返回按顺序分段处理。预算允许时，摘要或历史缺口提示放在本次 briefing 前。摘要用量计入本次委派。

直接带入历史时，`deferredWorkerHistory` 在模型输入之外保留对应的旧 briefing，供后续摘要使用。摘要成功后清空。若摘要失败或本次无法带入历史，`deferredWorkerHistory.retryFrom` 指向来源检查点。下次委派可沿检查点 ID 找回连续多次遗漏的记录，与之后的工作合并，再决定是否压缩。若缺口提示也超出预算，则仅保留它用于用量结算。见 [FileSaver 重载测试](../../../services/host/src/agent/workerHistoryFork.test.ts)和[私有摘要设计](https://github.com/pinpawo/pinpawo-agent/issues/1183)。

### 消息归属

[Agent Messages](../../../packages/pet-agent/src/agent/messages/index.ts) 统一管理消息归属、作用域、按原始时序选择、工具协议和选择诊断。Root 和 Worker 子图各自保存消息。[角色视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)决定读哪些 lane、哪些轮次保留原生调用对，以及如何呈现目标和旧委派。

| 消息 | 可见范围 |
| --- | --- |
| 用户消息、主会话回复 | Root 中未标 lane 的主会话，由 `.main()` 选取 |
| Entry 路由调用、确认和错误回执 | `entry_routing` lane，Entry 只看本轮纠错。运行时根据本轮路由回执选择 Supervisor 视图，Supervisor 和 Worker 模型均不接收路由对 |
| Entry 明确交接的目标 | `goal` lane，Entry 不读取，Supervisor 只取本轮目标，Worker 读取全部保留目标 |
| 委派调用与结果 | 主会话中的原生调用对。工具回执的 `artifact` 保存执行状态、可空的 `delivery` 和已发布的文件引用 |
| Worker 私有工具调用和回执 | 工单的 Worker 子图内按 `capability:<name>` 记录。同单继承私有历史，本次委派按完整作用域提取 |
| Worker 的 Note、同批工具调用与回执、有效的最终文本 | Root 的 `evidence` lane。Supervisor 直接读取所选轮次，Entry 和 Worker 不读取该 lane |
| Worker 私有摘要、内部推理和附件正文 | 执行记录查询不返回这些内容 |
| Supervisor 内部控制、确认及查询消息 | Root 的 `supervisor` lane，按 run 归属。委派请求及回执单独进入主会话 |

### Agent Messages 的证据查询

[Worker 提示](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts)鼓励在调用工具执行或核实关键操作时，在同一条消息中简短说明意图。委派结算时，Root 按本次委派的作用域[提取](../../../packages/pet-agent/src/agent/messages/evidence/workerProgress.ts)带有公开文本的 `AIMessage`（Note）和同批配齐的 `ToolMessage`，包括错误回执。没有 Note 或回执不齐的批次跳过。若有有效的最终文本，再保留对应的末条 `AIMessage`。即使没有最终文本或后续触发保护，已配齐的 Note 批次仍可发布。

Root [写入](../../../packages/pet-agent/src/agent/messages/evidence/records.ts)这些原生消息时保留各自的消息 ID 和工具调用配对，标明会话、轮次、工单、能力、任务和委派。工具回执只带公开文本与调用信息、状态，私有推理、用量和工具 `artifact` 留在子图。

Supervisor 优先使用[当前视图](#角色视图)中已提供的证据。只有本次视图的 `directReadRunIds` 之外还有历史交付或笔录候选时，才绑定 [`query_agent_messages`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts)。指定 `message_id` 也无法通过该工具重读范围内的执行。[查询器](../../../packages/pet-agent/src/agent/messages/evidence/query.ts)按工单和委派关联两类历史记录。

- **Delivery** 从主会话中已配对的 [`delegate_capability` 回执](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)读取。Root 在构造回执时确定 `ToolMessage.id`，并行返回时保留该 ID。模型看到的执行回执和查询记录都用顶层 `message_id` 表示这个消息 ID。Supervisor 可以据此找回当时的任务、交付正文和产出物引用。对直读范围外的执行，即使没有 Note、原工单已退出清单或本轮已不提供该能力，仍可回查交付。
- **Note** 从 `evidence` 中的原生调用对还原为 `progress` 查询记录，`message_id` 取 Note 的消息 ID。独立的最终文本不重复计入 `progress`。查询限于本会话中本轮仍可用的能力。每次主动查询时，清单中须仍有相同 ID 和能力的待办或已完成项。修改目标描述后仍能回查原笔录和同批工具回执，记录中的 `task` 保留委派时的目标。

工作目录和授权版本的变化不影响这两类记录的回查。查询不会重新执行工具、恢复工单、签发附件或登记完成。Note 可能只是 Worker 的打算，执行结果以工具回执为准。

Worker 仍应在最终文本中说明本次委派的结果、关键依据和限制，并按需给出产出物引用。已有信息足够时，Supervisor 可以直接答复。Note 无需覆盖每次调用。缺少关键事实且没有可用记录时，Supervisor 可以说明缺口或请原工单补充。查不到记录不能据此重复执行可能已生效的操作。见[交付与回查回归](../../../tests/agent-evals/src/worker-progress/README.md#评阅边界)。

可以按 `kind`、`capability`、`work_item_id`、`run_id`、`delegation_id` 和 `message_id` 组合过滤。工具只返回历史记录，`period` 均为 `previous`。委派从新到旧，同次委派内按发布顺序。每页默认 8 条、最多 32 条，后续页沿用过滤条件并传入上一页的 `next_offset` 作为 `offset`。空结果无法证明某个操作从未发生。

每次查询返回的 Delivery 正文合计最多 16,384 个 Unicode 码点。下一条超出余额时，`next_offset` 指向该条记录。长交付可用 `message_id` 定位。简略模式保留首尾，`detail: "full"` 在正文超过 16,384 个 Unicode 码点时先返回第一段。按 `text_offset` 从指定位置读取，每次最多 4,096 个码点。需要某项事实时，可以在该条交付中用 `text_search` 查找区分大小写的原文片段。继续阅读时去掉关键词，将返回的 `next_text_offset` 传为 `text_offset`。正文位置与多条记录的分页位置各自独立。

例如在[等待用户说“继续”的场景](../../../tests/agent-evals/src/evidence-lane/recovery.ts)中，北仓已签发，东仓还在等确认，期间又签发了 24 张访客证。即使下轮只剩东仓待办，且摘要没有北仓编号，成功 `continue` 后仍能从同一清单的 Evidence 直读北仓 Worker 的最终文本。[回归测试](../../../tests/agent-evals/src/evidence-lane/whole-queue.test.ts)核对东仓 Worker 返回前后的模型输入，北仓和访客证的记录都在。用户只要两仓的放行凭证，答复应给出两个编号，省去访客证。若用户另问直读范围外的旧批次，Supervisor 可以用 `{"kind":"delivery","capability":"north"}` 查找历史交付。

有历史查询结果时，Supervisor [组装模型请求](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)会估算包括系统提示、工具定义和查询结果的输入量。估算超过模型窗口扣除生成预留后的容量时，按从旧到新的顺序将查询正文替换为带原调用 ID 的超限提示。此保护只处理查询结果。是否缩小查询范围或直接答复仍由模型决定。

Supervisor 工作历史只保留查询的简短回执。已发布的记录随 Root 状态持久化，可以跨委派、压缩和重启查询。工具参数和返回正文仍可能包含敏感信息，Root 状态及调试 trace 需要按私有数据处理。

### 角色视图

[查询器](../../../packages/pet-agent/src/agent/messages/query.ts)管理消息归属和时序。
[角色视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)统一选择 Root 历史，跳过摘要已覆盖的主线原件。[Entry](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) 读取主会话视图和本轮路由，将历史派发与结果呈现为[只读执行数据](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts)，保留本轮原生纠错反馈。

[Entry 路由节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts)只执行本轮最新决策中的唯一调用，通过原生 `tool.invoke` 校验参数并触发工具事件。请求和回执使用相同的 lane、runId 和工具调用 ID。重试和跨轮调用可以复用历史回执中的 ID。
新回复的 `message.id` 若与已保存的消息冲突，[模型调用层](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.ts)为新消息分配独立的消息 ID，避免覆盖旧消息。此处理保留工具调用 ID。
已绑定的路由工具报错后，Entry 若直接回答，Root 保留失败对，主会话只展示用户请求和回复。
重试后成功交接时，Root 只接收成功的路由对。未绑定工具的纠错反馈只用于当次重试。

Supervisor 分为[入口](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts)和[边界](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts)两个视图。
两阶段都选择 main、本轮 `supervisor` lane 和 `.goals({ runId })`，保留本轮提交、派发及回执。裸 `continue({})` 没有本轮目标消息，Supervisor 不会把最后一次临时请求当作继续目标。

[每次构造 Supervisor 视图时](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)，Supervisor 都从 Root 已有的 `runId` 中选择本次直读的执行轮次（`directReadRunIds`）。这个范围同时决定哪些可见委派保留原生调用对、哪些 Evidence 直接读全文、哪些执行留给历史查询。范围外仍可能看到主线对话、摘要和投影为结果数据的旧委派。内部控制消息另用 `controlRunIds` 选择。两个范围都包含本轮，不写入清单或检查点。

| 阶段 | 除本轮外，哪些轮次进入直读范围 | 旧 Supervisor 控制消息 |
| --- | --- | --- |
| 入口 | 最近至多四轮具有配套控制步骤的完整示例（`exampleRunIds`） | 仅示例中的成功清单变更 |
| 本轮成功 `continue` 交接及此后每次 Worker 回程 | 当前清单曾分配的全部工单在 Root 原始记录中有实际执行的轮次 | 无 |
| 其他路由的 Worker 回程 | 当前清单中待办或已完成工单仍有可见执行对的轮次 | 无 |

[Supervisor 节点](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts)在 `workQueueRunId` 等于本轮 `runId` 时使用边界视图。该视图检查[本轮最后一条 `entry_routing` 消息](../../../packages/pet-agent/src/agent/messages/query.ts)。只有该消息是 `continue` 的成功回执时，才从 Root 的[原始执行记录](../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts)中按 [WorkQueue 已分配的工单 ID](../../../packages/pet-agent/src/agent/workQueue/queue.ts)选取轮次。工单 ID 必须与清单前缀匹配，序号也须在已分配范围内。

因此，已完成、执行后取消或临时插入的工单即使已退出清单，或主线执行对已被摘要覆盖，仍能选中其执行轮次。未执行的工单不会增加轮次。选中后按整轮读取 Evidence，主线只回放仍可见的原生调用对。旧清单控制步骤和已被摘要覆盖的调用对不会重新进入上下文。直读历史不恢复工单，也不重发附件。

Supervisor 的新消息会写回 Root。[消息 ID 检查](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.ts)覆盖当前子图和完整 Root 历史，包括模型看不到的 Entry 路由和已被摘要覆盖的原件。若 `message.id` 与已有消息相同，只为新消息分配独立的消息 ID，保留原有 `tool_call_id`。

两阶段都按 `directReadRunIds` [直接读取证据](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEvidence.ts)。同一会话、能力仍可用的 `evidence` 消息按原顺序全文进入模型输入，无需再逐条匹配清单或主线回执。Supervisor 不另做预览或移除整批证据。多次委派的全文叠加后仍可能超出共享输入窗口。

若某能力已退出当前目录，其 Evidence 不进入模型输入。即使如此，已选中轮次的交付仍在主动查询范围之外。若主线回执也已被摘要覆盖，Supervisor 可能看不到原交付全文。

[Supervisor 的职责](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt.ts)包括理解用户当前要的结果、组织委派并验收、向用户交付答复。Worker 的末次文本在模型输入中可以呈现为助手消息，不能据此认定用户已经收到。要求汇总时，最终答复应覆盖用户索要的各部分，包括此前完成的部分。只问单项时，答复聚焦该项。

若已选中同次委派的相同最终文本，Supervisor 模型看到的原生委派回执省去重复的 `delivery`，没有文本时也省去空值。回执仍保留 `message_id`、执行状态、停止原因和文件引用。主线原件不变，Entry 和 Worker 仍可从回执读取有效的文本交付。

[Capability](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts) 的模型视图选择主会话视图和全部保留的目标，单独传递本次 briefing。
Worker 与 Entry 共用历史派发的结果视图，旧 run 的完整调用对只显示带状态的 `previous_execution`，本轮已配对的派发及 Worker 自己的工具交互保留原生形式。
Root 保留主会话原件。Worker 分支的 `messages` 依次写入渲染后的主会话视图、可用的私有历史和本次 briefing，后续工具交互直接追加。[工具协议检查](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.ts)为新调用分配 ID 时仍保留所选主会话原件中的调用 ID，包括仅以数据呈现的旧委派。
Worker 的系统提示省去当前委派 ID、历史交付目录及查找说明。当前身份保留在 briefing 元数据和执行上下文中，历史交付随回执展示。
四个视图共用[选择诊断](../../../packages/pet-agent/src/agent/messages/projection.ts)，每次选择记录工具协议过滤后可见的 Root 历史 ID、排除原因和转为数据的调用与结果 ID。临时上下文、工具循环新增消息及 Worker 私有历史不计入这个范围。字段见[上下文注入图](../../reference/runtime/context-injection-map.md#history-selected-for-each-role)。

### P1 行为基线

[角色输入测试](../../../tests/agent-evals/src/agent-messages-context.test.ts)在脚本模型收到请求时对比各角色的消息 ID、类型、正文和顺序。[模型调用测试](../../../packages/pet-agent/src/agent/orchestrator/modelInvocation.test.ts)另行对照选择诊断、并行工具回执、附件和 Root 原件。[本地 HTTP 回放](../../../tests/agent-evals/src/supervisor-provider-replay.test.ts)检查发给模型服务的消息和工具定义。在空会话连续委派两次的用例中，P1 基线在首份交付发布后绑定查询工具。当前两次委派都在直读范围内，全程无需绑定历史查询工具。

以下是 [#1207](https://github.com/pinpawo/pinpawo-agent/issues/1207) 整合前复核的差异。路由显示已在 P2 第一步处理。当前 `continue` 的直读范围见[角色视图](#角色视图)。

- **路由显示**。显式交接在路由对后追加隐藏的 `goal`。原实时路径只取末尾连续可展示的消息，漏掉了这对记录，重载可见。裸 `continue({})` 没有此差异。
- **旧委派回放**。同一旧轮执行了 A、B 两项，当前清单只继承 A 时，Supervisor 边界仍原生回放该轮保留下来的 A、B 两对。未继承时两份结果都呈现为只读数据。
- **部分压缩**。[模型视图中只留下 B 的执行对](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.test.ts)时，自动压缩传入新轮 ID，会移除旧轮清单控制对。手动压缩没有传入当前轮 ID，会保留旧控制对，下一轮仍可能把它和 B 一同当作示例。自动压缩在原轮内也会保护本轮控制对。
- **查询交接**。发起查询的 Supervisor 在该次决策中能看到查询正文。委派后只回放带原工具调用 ID 的简短查询回执，原生委派交付和已发布的记录各自保留。[#1206](https://github.com/pinpawo/pinpawo-agent/issues/1206) 跟踪由此产生的漏报和重复查询风险。

### P2 第一步 · Agent Session 投影

[实时事件](../../../services/host/src/events/rootStreamEventAdapter.ts)先按本轮归属截取 Entry 写入，再与[重载](../../../services/host/src/conversation/transcriptProjection.ts)共用[会话消息投影](../../../services/host/src/conversation/sessionMessages.ts)。主线公开消息和非合成的 `entry_routing` 进入会话，内部 `goal` 不另作用户输入。清单、审批、Worker 进度和回复引用保留各自的通道。

单次委派仍在交接时显示。并行委派原先同时发布临时批次和各分支，批次没有对应回执，结束时会多出中断记录。[主线公开消息判断](../../../packages/pet-agent/src/agent/messages/query.ts)排除拆分时会删除的临时批次。分支写回 Root 时才显示自己的调用和结果。若一项完成、另一项待审，会话保留已完成的调用和审批卡。恢复后不重发已完成分支。

[Host](../../../services/host/src/agent/agentGraphService.ts) 通过 `graph.stream()` 和 `graph.getState()` 读取事实。两条路径都按写入顺序将回执匹配到同轮、同 lane、同调用 ID 的未结算调用。V5 仍以原消息 ID 和调用 ID 结算，恢复时允许请求 ID 变化。

[离线对照](../../../tests/agent-evals/src/agent-session-projection.test.ts)经 V5 协议分别检查连续事件、重连后的事件和重新读取的快照。暂停时核对已完成的工单和审批数量，批准后核对两份交付引用及实际执行次数。快照允许省略临时进度，分支顺序也可不同。[CLI](../../../services/host/src/commands/exec.ts) 的 `mainToolCalls` 随公开调用计数，补发路由和去除临时批次都会改变这个指标。

### 主会话压缩与交付引用

Root 按原顺序保留主会话原件，包括委派调用和回执。压缩标记已由摘要覆盖的主线消息，后续模型请求和下一次压缩跳过这些原件。Agent Session 仍可投影原始会话，Supervisor 可以直读选中轮次的 Evidence，或回查范围外的交付。

[保留规则](../../../packages/pet-agent/src/agent/orchestrator/messageViews/retention.ts)为模型留下最近的上下文、本轮最新委派回程及回复可能需要的附件所对应的完整调用对。附件按工作项取本轮最后一次实际执行。[回复附件](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts)只从本轮符合条件的交付中选取。历史委派可以进入摘要，即使工单仍处于 `pending`。目标消息另行保留，长会话中可能增加 Worker 的输入开销。

[自动压缩](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts)和 [Host 手动压缩](../../../services/host/src/agent/agentGraphService.ts)都使用同一份快照中的工作清单和消息。[主会话摘要](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.ts)是一条合成消息，包含两部分。

- **文本**记录用户决定、已完成的工作、等待条件和最终交付范围。Entry、Supervisor 和 Worker 按各自的主会话视图读取。
- **交付引用**保存在 `deliveryReferences` 元数据中。摘要模型根据可见工单，从上次选中的引用和本次进入摘要的交付中重新选择。可引用 Delivery 或其文件，并说明用途和可选的关联工单。原工单退出清单后，其交付仍可关联另一个待办。例如北仓已完成，东仓待办仍需北仓编号以便汇总。

[引用选择](../../../packages/pet-agent/src/agent/orchestrator/compactionReferences.ts)使用本次请求内的短标签。提示词鼓励模型按重要性排列引用、简述用途，保留继续工作和交付所需的来源，也可以不选任何引用。运行时从合法候选还原精确的消息 ID 和文件 URI，忽略未知来源、无效工单和重复标签。引用条数、总长度和用途说明长度均无固定上限。多次压缩只滚动保留一份摘要，每次由模型重新选择引用。

摘要模型读取交付正文的首尾预览，每条最多 1,024，单次合计最多 16,384 个 UTF-16 代码单元。返回空内容、输出截断或摘要 JSON 无法解析时，带候选引用的压缩最多重试一次。若再次失败，原历史保持不变。

[Supervisor 上下文](../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent.ts)只展示直读轮次以外的查询引用。展示前通过回执的 `ToolMessage.id` 核对主会话中的交付和文件引用。`related_work_item_id` 表示可能使用这份交付的工单，查询时用 `message_id` 定位原交付。Entry、Worker、Toolkit 和 SDK 的消息视图都移除引用元数据，检查点重载时同样处理。引用本身不改变清单，不重发历史附件。查询正文只在当次决策中可见，Worker 返回后按边界视图重新确定直读和历史查询的范围。

预览和分页限制单次读取的正文量。引用过多仍会占用模型的上下文窗口。保留原件会增加检查点体积。摘要模型仍可能遗漏约定。参见[连续压缩与长交付验证](../../../tests/agent-evals/src/evidence-lane/README.md#主会话压缩后的交付回查)。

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
- [清单和预算测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workQueues.test.ts)覆盖非首项派工、预算耗尽、审批拒绝和能力不可用。
- [真实 Root 图的模型对照](../../../tests/agent-evals/src/queue-root.md)记录相同输入下的副作用、回复和跨轮恢复，包括失败样本与实验边界。
- [并行委派对照](../../../tests/agent-evals/src/parallel.md)覆盖真实 Worker 并行、依赖、审批与中断。[Host 恢复测试](../../../services/host/src/agent/parallelReview.test.ts)另用文件检查点验证整批审批及中断重开。[停止与继续评测](../../../tests/agent-evals/src/review-runtime/continuity.md)覆盖同工单再委派、私有上下文和改目标。
