# Supervisor 双队列与单项委派

状态：**设计草案，待评审**。本文不代表已经实现，也不改变当前运行行为。

## 要解决的问题

当前 [`delegate_capability` 的准备逻辑](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/delegateCapabilityTool.ts)
通过 `currentSupervisorTask` 从计划中选任务。这样，选任务和执行任务耦合在一起。
`#1129` 只验证了执行器可以接收独立项，没有通过 Supervisor 验证双队列选择，已经关闭。
本设计从 `main` 出发，先把双队列和单项执行作为一个完整的边界验证，再接 Entry。

## 设计

```text
plan.items           有序，取首个有效待处理项 ─┐
independent items    无序，显式指定 index      ─┴─→ Supervisor 选 (来源, index)
                                                   → delegate_capability(已选工作项)
                                                   → 既有 Supervisor 回程
```

| 对象 | 谁持有 | 如何选取与结束 |
| --- | --- | --- |
| 计划队列 | 现有 `runSupervisorState.plan` | Supervisor 只可选择当前可推进的第一项。要改顺序，走现有计划调整路径；验收仍走现有计划机制。 |
| 独立队列 | Supervisor 本轮输入或私有工作视图 | 只有显式指定 index 才选择一项，不走 FIFO，不把候选登记为持续待办，不写入 Root 或 `plan`。 |
| 已选工作项 | 既有原生工具调用 | 两个来源共用工作项结构和执行器。稳定的计划项身份只用于计划关联；独立项不借用计划项 ID。 |

- **选择由 Supervisor 负责。** `(来源, index)` 只在当前候选列表有效。Supervisor 在发起委派前完成解析；无效索引或试图跳过计划当前项时，不执行，不静默回退到另一队列。
- **执行器接收已选定的项。** `delegate_capability` 不再通过计划或历史消息重选任务。不新增 Root 队列、转交状态字段、选队列 middleware 或第二套 delegation 工具/节点。
- **结果回到现有 Supervisor。** 计划项结果沿用当前验收和交付；独立项结果参与本轮回答，不调用计划验收，不因为旧计划还有待办而在这轮继续执行旧计划。旧计划等待之后明确继续。
- **审批恢复的是这次调用，不是队列。** 让已有原生工具调用和 checkpoint 保存恢复所需的已选项与调用身份。审批恢复不重新按 index 选项，不增加第二份恢复现场。遵循[现有审批契约](review.md)和[仓库自测兼容约定](../../../AGENTS.md)，不加历史 checkpoint 兼容；上线检查与代码兼容是两件事。

独立队列描述本轮可选项，不承诺存下所有未选项或自动做完它们。需要跨轮推进的多步工作仍走计划。
这两个队列在 Agent 内部，不是 Studio Dispatch 队列，不改 Host、TUI 或 Studio 协议。

## 推进计划

### 1. 先让两种来源都经过真实 Supervisor

从当时的 `main` 单独起实现 PR，不复用已关闭的分支。保持
[现有 Supervisor runner](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner.ts)
为入口。在该入口提供本轮独立候选，复用现有计划状态；接同一执行器和同一回程。本阶段不注册 Entry 的独立工具。

合并门槛：

1. **计划路径：** 用真实 Supervisor 路径执行当前项并验收；确认原顺序和交付保留。显式选后续计划项不能执行。
2. **独立路径：** 留一个未完成的旧计划，给 Supervisor 两个独立候选，显式选第二项。只执行第二项，旧计划、状态和原顺序不变，结果从现有回程交付。越界或缺少选择时没有工具副作用。
3. **恢复路径：** 第二项需要审批时，从同版本 checkpoint 恢复；确认原生调用身份不变、实际动作仅发生一次、旧计划未动。不能把测试直接向 ToolNode 注入任务当作双队列验收。
4. **可见性：** 与现有计划路径比较工具事件、审批结果和附件/交付，检查外层 API 无需适配。跑 Agent 回归和相关 eval；脚本模型与真实模型结果分开报告。

### 2. 再从 Entry 接一次性委派

在第一阶段过审并合并后，另开 PR。Entry 的 `delegate_once` 只把本轮意图交给 Supervisor，不直接执行 Capability，也不提交单项临时计划。直接回答、`plan_request`、`continue` 保持现有职责。真实模型 eval 要覆盖一次执行、原计划继续、多步新计划、拒绝或取消审批，验证已有 Reviewer 场景也能经过明确的入口和正常回程。

上线前在测试 Host 走完整链路。若要切换仍有旧版待审批的 Host，先确认并处理它们，不假设旧版等待现场能由新版本续跑。

相关设计：[Root、Supervisor 与 Capability 的状态与交接](run-scoped-supervisor-session.md)。
