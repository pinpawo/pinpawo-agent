# Supervisor 的当前工作清单

**设计草案，已接入运行图，待评审。** 同一会话以主消息承载上下文，Supervisor 用一份 WorkQueue 跟进当前工作。Entry 的路由描述用户这次需要做什么。委派次数、执行顺序、何时登记完成均由模型结合上下文判断。详见 [Root 交接与恢复](run-scoped-supervisor-session.md)。

## 三个工具共用一份清单

[WorkQueue](../../../packages/pet-agent/src/agent/workQueue/queue.ts) 按创建顺序保存工作项。通过 `createWorkQueue(idPrefix)` 创建清单，调用 `queue.apply(change)` 修改它。`idPrefix` 只用于生成和校验工作项 ID。队列不读取消息或执行证据，核心模块不依赖 LangChain。

[工具适配器](../../../packages/pet-agent/src/agent/workQueue/tools.ts) 中的 `createWorkQueueTools(queue, delegate, capabilityNames)` 按[工具对照实验](../../../tests/agent-evals/src/work-queue.md)的 B 组设计，返回三个 LangChain 工具。

| 返回字段 | 模型可调用的工具 | 队列操作 |
| --- | --- | --- |
| `listWork` | `list_work({})` | 只读。调用 `queue.list()` 返回待办和已完成项的 ID、能力、目标和状态 |
| `updatePlan` | `update_plan(change)` | 调用 `queue.apply(change)` 一次提交清单变更，返回更新后的清单。不会派工 |
| `delegateCapability` | `delegate_capability({ item })` | 调用 `queue.dispatch` 按 ID 派工，可附带 `briefing`。返回委派结果，不会自动登记完成 |

模型按需选择工具，调用顺序不限。例如，已知北仓 `q-1`、东仓 `q-2`、南仓 `q-3` 的 ID 时，模型可以直接先办南仓。以下为工具调用示意。

```ts
delegate_capability({ item: 'q-3', briefing: '只办理南仓' });

// 南仓已办妥。用户又要求取消北仓、追加西仓。
// 模型可以在同一次修订里登记南仓完成，东仓保持原样。
update_plan({
  complete: ['q-3'],
  remove: ['q-1'],
  add: [{ capability: 'issue', objective: '给西仓签发一张通行证' }],
});
```

### `update_plan` 的增量操作

| 输入 | 队列行为 |
| --- | --- |
| `add` | 追加新工作项。队列分配 ID，移除旧项后也不复用其编号 |
| `update` | 按 ID 修改待办的能力或目标，保留原 ID。委派返回后，只要仍为待办就可以修改 |
| `complete` | 将指定待办登记为 `completed`，可一次指定多项，无需逐项提供回执 |
| `remove` | 将指定待办标为 `superseded`，从清单视图隐藏，本轮快照保留该项 |

一次 `apply` 只修改指定项，新项追加到末尾。按任意顺序派工或勾选完成，已有项的相对顺序都保持不变。相同 ID 的冲突修改、无效引用或修改正在交接的项都会使整个变更失败。一次原子更新仅覆盖这一份队列，不涉及撤销已经发生的外部操作。

清单没有独立的计划目标。用户修改交付要求时，模型结合本轮请求和可见上下文判断哪些待办和已有交付仍然适用。续办同一项时可以直接修改，独立工作应分配新 ID，避免沿用原 Worker 的私有历史。两种操作都不改写已经发生的执行。

`pending` 只表示清单上尚未结项。暂时搁置、等待确认和已经交付但尚未登记的工作都可能处于这个状态。切换话题本身不表示取消旧工作，待办的存在也不能证明用户授权本轮执行。

[Supervisor 提示](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt.ts)引导模型根据对话中约定的下一步和触发条件理解“继续”，保留无关的暂缓工作。指向不清时应询问用户。摘要遗漏了交付结果也不能据此认定工作尚未执行。对于可能已经产生外部影响的操作，结果不明时应先核实或询问用户。用户只要求某一项结果时，回复应限于该项。

### 委派、证据与恢复

- `select` 按 ID 查找待办，`dispatch` 把选中项的只读快照交给调用方。任何顺序均可，显式重试沿用原 ID。没有指定目标时不会选择队首。委派返回不自动勾选完成。
- 一次交付可能同时满足多项要求，用户也可能自行完成其中一项。清单记录调用方的完成判断，登记完成本身不证明工具执行过。执行方负责记录实际结果、工单归属和附件。
- `dispatch` 的回调尚未结束时，同一实例保护目标项，避免其被改写、移除或提前勾选。回调结束后解除保护。
- `snapshot()` 导出可序列化的 ID 前缀和有序清单。`snapshot({ pendingOnly: true })` 只导出待办，保留其 ID。若按清单长度无法推算下一个序号，快照同时携带 `nextSerial`，即使清理的是最后一项也不会复用编号。调用方用 `createWorkQueue(snapshot)` 恢复，负责选用最新快照并协调写入。快照不包含回执、在途委派和执行锁。

## 生产接入与验证

在仓库根目录运行独立的[队列测试](../../../packages/pet-agent/src/agent/workQueue/queue.test.ts)和[工具测试](../../../packages/pet-agent/src/agent/workQueue/tools.test.ts)。

```sh
node --import tsx/esm --test packages/pet-agent/src/agent/workQueue/*.test.ts
```

[最初的接入方案](https://github.com/pinpawo/pinpawo-agent/issues/1172)曾考虑为不同目标保存多份计划。同一会话现在通过主消息共享执行结果，用一份清单跟踪工作。Supervisor 自行决定何时登记完成或移除失效工作。[Root 在新一轮开始时](run-scoped-supervisor-session.md#入口与当前工作)只保留待办。长期等待确认的工作可以保留，期间已登记完成的插单会逐轮退出。单次委派结束、主消息压缩和正常回复都不会自动登记完成。

[Supervisor](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 从 Root 快照恢复队列，通过同一套工具读写当前工作。模型请求末尾展示最新清单，包含稳定的 ID 和状态。已知 ID 时可以直接派工。工具回执和临时视图都不追加旧的整体目标。

[Root 对照评测](../../../tests/agent-evals/src/queue-root.md)基于实际执行和回复核对跨轮继续、压缩与目标变更。[多轮回归](../../../tests/agent-evals/src/queue-root.test.ts)用 `independentOnce` 检查三次独立请求。另用 `pausedOnce` 和 `pausedOnceCompressed` 在东仓待办期间连续签发访客证，最后只说“继续”，核对实际签发与编号、持久化清单、模型可见项和工单身份。生产中的能力目录、审批、持久化和附件归属由运行图处理。

### Supervisor 决策期间的恢复

[Supervisor 子图](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts)始终继承 Root 的 checkpointer，包括可调用 `query_agent_messages` 时。每次决策从 Root 已提交的清单开始。子图 State 保存可序列化的 WorkQueue 快照，清单工具、进度视图、历史查询和委派都读取当前步骤的快照。

- `update_plan` 成功时，在同一个 LangGraph `Command` 中提交新快照和成功回执。无效修订沿用原清单。
- [批次校验](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)对每次模型响应校验一次，同批工具共享结果。若续跑直接进入工具节点，首个调用根据已保存的模型响应和清单快照重新校验一次。校验结果只在本次调用期间保留，拒绝回执仍按工具调用 ID 写入消息。
- 同一次决策使用固定的能力目录。续跑后调用 `capability_details` 时，[DocumentReader](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDocuments.ts) 根据已披露名单补计文档用量。并行读取共享剩余预算，同一份文档只返回一次正文，重复请求通过 `alreadyDisclosed` 得知该文档已提供。
- 委派、最终答复和 Supervisor 自身步数耗尽时，Root 接收最后生效的清单。调用方更严格的步数上限仍向上抛出。

并行委派通常由 `Command.PARENT` 将原始请求和清单一起交给 Root。若子图已写入模型响应、Root 尚未写入交接结果，此时显式续跑可能跳过已完成的模型节点。[Supervisor](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 只检查本次决策新增的最后一条消息。通过同一套并行委派校验后，[Root](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts) 沿用原调用 ID 和清单进入原有的并行分派节点。Root 已写入交接结果时，LangGraph 直接沿用该次写入。用户发起新一轮时仍由 Entry 路由。

同一次决策中断后可以从子图恢复查询正文。委派返回后是一次新的 Supervisor 调用，仍从主会话和本轮 `supervisor` lane 选取消息。上一次查询的回执沿用[原有占位规则](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)。子图 checkpoint 可能额外保存查询正文。

[恢复测试](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/checkpoint.test.ts)在同一线程重建运行图并显式续跑，核对模型输入、清单、工具回执和 Root 结果。并行交接测试分别从 Root 写入前、写入后以及连续两次在写入前中断的保存点恢复，核对每次调用对应的工单、回执消息 ID 和 Worker 执行次数。

```sh
node --import tsx/esm --test packages/pet-agent/src/agent/orchestrator/runSupervisor/checkpoint.test.ts
```
