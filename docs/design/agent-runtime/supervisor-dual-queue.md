# Supervisor 双队列与单项委派

状态：**设计草案，待评审**。本文不代表已经实现，也不改变当前运行行为。

## 要解决的问题

当前 [`delegate_capability` 的准备逻辑](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/delegateCapabilityTool.ts)
通过 `currentSupervisorTask` 从计划中选任务。这样，选任务和执行任务耦合在一起。
`#1129` 只验证了执行器可以接收独立项，没有通过 Supervisor 验证双队列选择，已经关闭。
本设计从 `main` 出发，先把双队列和单项执行作为一个完整的边界验证，再接 Entry。

## 设计

```mermaid
flowchart TD
  P["计划队列 · 有序，取当前待处理项"] --> S["Supervisor · 选来源和 index"]
  O["独立队列 · 本轮持有，显式选项"] --> S
  S -->|"传完整工作项"| D["delegate_capability · 只执行"]
  D --> R["现有 Supervisor · 按来源收尾"]
```

| 对象 | 谁持有 | 如何选取与结束 |
| --- | --- | --- |
| 计划队列 | 现有 `runSupervisorState.plan` | Supervisor 只可选择当前可推进的第一项。要改顺序，走现有计划调整路径；验收仍走现有计划机制。 |
| 独立队列 | Supervisor 本轮输入或私有工作视图 | 只有显式指定 index 才选择一项，不走 FIFO，不把候选登记为持续待办，不写入 Root 或 `plan`。 |
| 已选工作项 | 既有原生工具调用 | 两个来源共用工作项结构和执行器。稳定的计划项身份只用于计划关联；独立项不借用计划项 ID。 |

- **选择由 Supervisor 负责。** `(来源, index)` 只在当前候选列表有效。Supervisor 在发起委派前完成解析；无效索引或试图跳过计划当前项时，不执行，不静默回退到另一队列。
- **执行器接收已选定的项。** `delegate_capability` 不再通过计划或历史消息重选任务。不新增 Root 队列、转交状态字段、选队列 middleware 或第二套 delegation 工具/节点。
- **结果回到现有 Supervisor。** 计划项结果沿用当前验收和交付；独立项结果参与本轮回答，不调用计划验收，不因为旧计划还有待办而在这轮继续执行旧计划。旧计划等待之后明确继续。

独立队列描述本轮可选项，不承诺存下所有未选项或自动做完它们。需要跨轮推进的多步工作仍走计划。
这两个队列在 Agent 内部，不是 Studio Dispatch 队列，不改 Host、TUI 或 Studio 协议。

## 正常路径与执行中切换

### Plan：建计划并顺序执行

```mermaid
flowchart TD
  E["Entry · plan_request"] --> P["Supervisor · submit_plan"]
  P --> S["选计划队列当前项"]
  S --> D["delegate_capability · 执行单项"]
  D --> R["回 Supervisor · review_current 验收"]
  R --> Q{"本轮继续计划？"}
  Q -->|"继续"| S
  Q -->|"结束本轮"| A["交付结果 · 保留计划进度"]
```

### Once：执行一个独立项

```mermaid
flowchart TD
  E["Entry · delegate_once（第二阶段接入）"] --> S["Supervisor · 从本轮独立队列显式选项"]
  S --> D["同一个 delegate_capability · 执行单项"]
  D --> R["回同一个 Supervisor · 交付并结束本轮"]
  R --> P["旧计划不变 · 不自动继续"]
```

Once 不调用 `submit_plan` 或 `review_current`，也不为本次执行造一个临时计划。

### 打断 Plan，改跑 Once

```mermaid
flowchart TD
  P["旧 run · 正在执行一个计划项"] -->|"显式打断"| S["停止旧 run，等它结算"]
  S --> K["保留原计划、已验收进度及已经返回的结果"]
  K -->|"开始新 run"| E["Entry · delegate_once"]
  E --> O["Supervisor 选独立项 → delegate_capability"]
  O --> R["交付 Once 结果；不自动继续旧计划"]
  R -.->|"用户之后明确 continue"| C["原计划项可验收已经返回的结果；不重跑工具"]
```

### 打断 Once，改跑 Plan

```mermaid
flowchart TD
  O["旧 run · 正在执行独立项"] -->|"显式打断"| S["停止旧 run，等它结算"]
  S --> K["不保留待恢复的 Once"]
  K -->|"开始新 run"| E{"Entry · 新计划还是继续旧计划？"}
  E -->|"plan_request"| P["Supervisor · submit_plan"]
  E -->|"continue"| C["Supervisor · 读原计划"]
  P --> D["选计划当前项 → delegate_capability → 走计划验收"]
  C --> D
```

**切换不是在同一个 run 里换队列。** 复用[现有新输入、取消与结算边界](incoming-input-boundary.md)。普通新消息不等于立即取消；确实要求打断时才走现有显式取消入口。当前 run 未结算时，不启动同一 Session 的下一轮。若已有原生审批等待，则按现有规则处理，普通新输入不能绕过它。双队列不实现另一套 stop、pause 或 resume。

停止不撤销已发生的工具副作用。未返回的执行不算完成，也不因切换自动重放。如果旧 run 已经返回结果、但还没验收，之后显式 `continue` 同一个计划项时，`review_current` 可以验收这个结果，不重新执行工具；结果仍归属原 run。这沿用[现有跨轮继续约定](incoming-input-boundary.md)，不适用于新计划、不同计划项或 Once，也不触发后台继续。

## 推进计划

### 1. 先让两种来源都经过真实 Supervisor

从当时的 `main` 单独起实现 PR，不复用已关闭的分支。保持
[现有 Supervisor runner](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner.ts)
为入口。在该入口提供本轮独立候选，复用现有计划状态；接同一执行器和同一回程。本阶段不注册 Entry 的独立工具。

合并门槛：

1. **计划路径：** 用真实 Supervisor 路径执行当前项并验收；确认原顺序和交付保留。显式选后续计划项不能执行。
2. **独立路径：** 留一个未完成的旧计划，给 Supervisor 两个独立候选，显式选第二项。只执行第二项，旧计划、状态和原顺序不变，结果从现有回程交付。越界或缺少选择时没有工具副作用。
3. **审批回归（不改审批）：** 若第二项的内部工具触发审批，沿用[现有 LangGraph 审批链路](review.md)恢复同版本的内部暂停点。确认不回查双队列、不重新委派，实际动作仅发生一次，旧计划未动。不能把测试直接向 ToolNode 注入任务当作双队列验收。
4. **可见性：** 与现有计划路径比较工具事件、审批结果和附件/交付，检查外层 API 无需适配。跑 Agent 回归和相关 eval；脚本模型与真实模型结果分开报告。

### 2. 再从 Entry 接一次性委派

在第一阶段过审并合并后，另开 PR。Entry 的 `delegate_once` 只把本轮意图交给 Supervisor，不直接执行 Capability，也不提交单项临时计划。直接回答、`plan_request`、`continue` 保持现有职责。真实模型 eval 要覆盖一次执行、原计划继续、多步新计划、拒绝或取消审批，验证已有 Reviewer 场景也能经过明确的入口和正常回程。

验收两个方向各一次：在第一项工作仍在执行时发出显式打断。记录旧 run 结算与新 run 进入 Entry 的先后；确认 Once 不被自动续跑，切换不替旧计划验收，新计划不拿旧调用当验收依据。另用普通新消息验证不会触发立即取消。

- **结果先返回，验收还没发生：** Plan 项返回结果后、验收前被打断 → Once 完成 → 用户显式 `continue`。按原计划项身份验收，原工具只执行一次。夹带一个附件，分别验证旧 Session 仍可看原交付、Once 不误带旧附件；记录续跑回复是否带回，不把附件呈现和计划验收混为一谈。
- **打断与原生审批同时发生：** 复用 Host 的现有回归。若旧 run 已留下审批，审批仍关联原 dispatch；下一条同 Session 输入等待，不跳过审批，也不重复执行。此项只验证既有边界，不改审批机制。

上线前在测试 Host 走完整链路。若要切换仍有旧版待审批的 Host，先确认并处理它们，不假设旧版等待现场能由新版本续跑。

相关设计：[Root、Supervisor 与 Capability 的状态与交接](run-scoped-supervisor-session.md)。
