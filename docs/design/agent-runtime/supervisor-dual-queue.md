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
  SP["Supervisor · submit_plan"] --> P["计划队列 · 有序，取当前待处理项"]
  SW["Supervisor · submit_work"] --> O["独立队列 · 本轮持有，显式选项"]
  P --> S["Supervisor · delegate_capability 选来源和 index"]
  O --> S
  S -->|"已选工作项 · 同一个调用 ID"| D["Root · Capability 执行器只执行"]
  D --> R["现有 Supervisor · 按来源收尾"]
```

| 对象 | 谁持有 | 如何选取与结束 |
| --- | --- | --- |
| 计划队列 | 现有 `runSupervisorState.plan` | Supervisor 只可选择当前可推进的第一项。要改顺序，走现有计划调整路径；验收仍走现有计划机制。 |
| 独立队列 | `submit_work` 写入本轮 Supervisor 私有状态 | 只有显式指定 index 才选择一项，不走 FIFO，不把候选登记为持续待办，不写入 Root 或 `plan`。 |
| 已选工作项 | 既有原生工具调用 | 两个来源共用 `WorkItem` 和执行器。稳定的计划项身份只用于计划关联；独立项不借用计划项 ID。 |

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
  P --> S["Supervisor · delegate_capability 选计划队列当前项"]
  S --> D["Root · 执行已选单项"]
  D --> R["回 Supervisor · review_current 验收"]
  R --> Q{"本轮继续计划？"}
  Q -->|"继续"| S
  Q -->|"结束本轮"| A["交付结果 · 保留计划进度"]
```

### Once：执行一个独立项

```mermaid
flowchart TD
  E["Entry · delegate_once 只交目标（第二阶段接入）"] --> W["Supervisor · submit_work 提交候选"]
  W --> S["Supervisor · delegate_capability 显式选项"]
  S --> D["Root · 执行已选单项"]
  D --> R["回同一个 Supervisor · 交付并结束本轮"]
  R --> P["旧计划不变 · 不自动继续"]
```

Once 不调用 `submit_plan` 或 `review_current`，也不为本次执行造一个临时计划。Entry 路由是一次模型调用；Supervisor 提交候选和看完确认后选项是两次。正常路径在真正执行前通常共三次模型调用，不计可选的能力详情读取；执行后的回复仍由现有 Supervisor 处理。

### 打断 Plan，改跑 Once

```mermaid
flowchart TD
  P["旧 run · 正在执行一个计划项"] -->|"显式打断"| S["停止旧 run，等它结算"]
  S --> K["保留原计划、已验收进度及已经返回的结果"]
  K -->|"开始新 run"| E["Entry · delegate_once"]
  E --> W["Supervisor · submit_work 提交独立项"]
  W --> O["Supervisor · delegate_capability 显式选项并执行"]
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

<a id="supervisor-structure-proposal"></a>

## 提案：Supervisor 的接口定义

Supervisor 由三部分组成：**本轮可用的 tools、tools 返回的 LangGraph `Command`、供 tools 操作的任务队列**。
以下是提议的接口，不是当前代码已经实现的形状。

### 1. 任务项和队列

```ts
type WorkItem = {
  capability: string;
  objective: string;
};

type PlanItem = WorkItem & {
  id: string;
  status: 'pending' | 'completed' | 'superseded';
};

type PlanState = {
  runId: string | null;
  goal: string | null;
  adjustedGoal?: string;
  plan: readonly PlanItem[];
};

type SupervisorInput = RunSupervisorInput & {
  work: 'plan' | 'once';
};

// 仅 Supervisor 私有状态；不属于它的输入或 Root 的计划快照。
type IndependentQueue = readonly WorkItem[];

type QueueSelection = { source: 'plan' | 'independent'; index: number };
```

- **计划队列**就是现有的 `runSupervisorState.plan`，不再复制一份。计划项额外携带跨轮识别的 ID 和计划进度。Supervisor 只能选第一个仍待处理的项；要改顺序，先调用 `adjust_plan`。
- **独立队列**初始为空，由 `submit_work` 写入本轮 Supervisor 的私有状态。它和计划队列交给执行器的是同一种 `WorkItem`；独立项不需要计划 ID 或计划进度。集合用数组提供 index，不表示执行顺序；只执行显式选中的一项，不自动消费余项，也不写回 Root。
- **index 的口径只有一个**：从 0 起，指工具当下看到的对应队列，计划队列包含原有已完成和已替换的项。因此 `[completed, pending, pending]` 的当前项是 index 1；独立队列 `[A, B]` 传 index 1 则选 B。计划创建、调整或独立项提交的工具结果应返回同一份索引视图；不得用过滤后的显示序号去查原队列。越界、选已完成项或选错队列都不产生执行；index 不跨轮、不作为持久 ID。

`SupervisorInput.work` 表示本轮哪类工作，由入口或已配对的本次调用确定，不读旧计划的 `runId` 来猜。Once 回程从本次调用得知来源，只消费本次配对结果，不从工作消息重建独立队列。保留的 `RunSupervisorInput` 是现有运行上下文，不代表新增另一份计划快照。

### 2. Tools → Command → 可写状态

Plan 使用现有五个 Supervisor tool 名称。Once 使用 `capability_details`、`submit_work` 和同名 `delegate_capability`，不暴露三个计划写工具。一次委派已经结算后，Once 不再暴露 `submit_work` 和 `delegate_capability`。直接回复仍是原生 AIMessage，不新增 finish tool。

| Tool | 模型输入 | 成功返回的 Command 与写入边界 |
| --- | --- | --- |
| `capability_details` | `{ names: string[] }` | 本地 `update: { messages, disclosedCapabilityNames }`，新增已披露的名称与配对结果；无 `goto`，不写计划。 |
| `submit_plan` | `{ tasks: WorkItem[] }` | 本地 `update: { messages, runSupervisorState }`，建立计划项；已有待处理计划不能覆盖，无 `goto`。 |
| `review_current` | `{ completed: boolean, reason: string }` | 本地 `update: { messages, runSupervisorState }`。保留现有验收条件；只有接受当前项才把它标为完成。无 `goto`。 |
| `adjust_plan` | `{ tasks: WorkItem[], currentTask: 'keep' \| 'replace', reason: string, adjustedGoal?: string }` | 本地 `update: { messages, runSupervisorState }`；按现有规则更新剩余计划并保留应留的项和证据。不执行任务，无 `goto`。 |
| `submit_work` | `{ items: WorkItem[] }` | 仅 Once 本地 `update: { messages, independentItems }`；按当前能力清单校验，整批替换本轮候选并返回索引确认，不跳转、不执行、不写计划。 |
| `delegate_capability` | `{ selection: QueueSelection, briefing: string }`（现有工具名；参数从仅 `briefing` 扩展） | Supervisor 解析选中的项，返回 `Command.PARENT`，`goto: 'capability'`。提交现有消息和披露增量，必要时提交已发生的 Plan 变更；**委派自身不改计划进度，Once 不提交计划字段**。 |

本地 Command 不跳 Root，由原有 Supervisor 循环接收配对结果。`submit_work` 和委派分开调用；没有提交的候选不可选，提交通常只含一项时也显式选择 index 0。可以保留通常的工具调用记录，但不把整张队列写入 Root 的工作状态，不新增或持久化索引 Map/Set。无效选择在 Supervisor 返回配对错误，既不 `goto capability`，也不转到另一队列。串行和通用错误反馈可留在 middleware；**选择队列、解析 index、生成委派 Command 均不放到 middleware**。

### 3. Supervisor 交给执行器的接口

```ts
type SelectedWork = {
  item: WorkItem;
  goal: string;
  briefing: string;
  origin:
    | { source: 'plan'; planItemId: string }
    | { source: 'independent' };
};
```

这个结构放在**原生工具调用交接**上，和同一个 `toolCallId` 一起进入 Root；模型输入里的 index 到此为止。Plan 传实际验收目标和计划项 ID；Once 传本轮目标，不借用旧计划目标或 ID。执行器校验运行时授权后，按 `item` 执行；它不读队列、不重选项、不读计划决定执行目标。它的 `Command.update` 只写 `messages`、`runIterationCount`、`sessionToolAuthorizations`。结果用原调用 ID 配对，保留明确的来源，供现有回程消费；不另建执行结果表。

代码归属：[`state.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state.ts) 管计划状态，
[`protocol.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol.ts) 定义共享任务项与交接结构，
[`agent.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 装配 Supervisor tools，
[`delegateCapabilityTool.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/delegateCapabilityTool.ts) 留 Root 执行；
当前 [`controlMiddleware.ts`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts) 中按工具名拦截委派的分支不再承担交接。
Supervisor 模型和 Root ToolNode 各看到自己边界的参数，但只有一个公开工具名和一次真实执行，不增加第二个委派节点或手拆模型输出。如果原生交接不能同时保留调用 ID 和正确的事件配对，先验证并带回评审，不偷偷加 Root 暂存字段。

<a id="delegate-argument-origin"></a>

### delegate_capability 的入参从哪里来

**Entry 决定走哪条路，Supervisor 决定具体做什么。** 一个 Capability 能交付的明确目标可走 Once；要分成多项验收的工作走 `plan_request`；用户明确要推进旧计划则走 `continue`。Supervisor 不重新路由，也不把无法一次完成的工作悄悄切到旧计划。

| 产生方 | 交给下一层的内容 | 不负责什么 |
| --- | --- | --- |
| Entry（第二个实现 PR） | `delegate_once({ objective })` 把这一次要做的事带给 Supervisor；完整用户请求、引用和约束仍来自现有本轮输入，不因一句简短目标而丢失。 | 不选 Capability、不产出执行 briefing、不生成已选工作项或直接调用执行器。一般问「有没有 Git 能力」仍可直接答；「去跑一下 Git 实际确认」才是执行请求。 |
| Supervisor 模型：提交 | 根据用户目标、上下文和现有能力清单给出 `WorkItem[]`。Plan 通过 `submit_plan` 写计划，Once 通过 `submit_work` 写本轮候选。 | 不让程序按能力清单自动拼出候选，也不在提交时执行。 |
| Supervisor 模型：委派 | 看提交确认，调用 `delegate_capability({ selection: { source, index }, briefing })`；briefing 只补本项可执行说明、已知证据和必要约束。 | 不在这一刻重写已选项的 capability、objective 或验收目标，不生成 planItemId、toolCallId 或授权。 |
| Supervisor 工具代码 | 用当前候选表校验 `source/index` 并取出同一个 `WorkItem`。Plan 从计划取验收目标和计划项 ID；Once 用本轮目标。程序把这些事实与 briefing 组成 `SelectedWork`，用同一个原生调用交给 Root。 | 不再问一次模型、不猜缺失索引、不静默换队列。Root 仍执行运行时授权检查。 |

例如「实际确认 Git 能用」：Entry 传目标；Supervisor 用 `submit_work` 提交「用项目检查能力执行 Git 版本检查」；读到索引 0 后，用同一个 `delegate_capability` 选它，并交代检查目录和要返回的证据。两步都在原有 Supervisor 循环里，不增加专门的模型节点，也不自动挑第一项。

### delegate_capability 返回后，谁可以写状态

现有回程不是简单的「工具返回 → 下一项」。工具先结算本次调用；普通返回经过 Root 的结算边界才重进 Supervisor；只有 `review_current` 接受后，计划才往前走。**本次保持回程的顺序与写入归属，变化只发生在选项，以及 Once 不走计划验收。**

| 时点 | 现有行为（以 main 为准） | 本次边界 |
| --- | --- | --- |
| Capability 结束 | [委派工具](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/delegateCapabilityTool.ts) 写配对 ToolMessage（交付、附件、用量等）、本轮委派计数和已有会话授权记录；不改计划项状态。无交付不等于验收通过。 | 两个来源都执行这些既有写入。不能因为 Once 不写计划就跳过计数或授权写回；也不能在工具返回时自动把 Plan 标为完成。 |
| Root 决定是否回 Supervisor | [`afterCapability`](../../../packages/pet-agent/src/agent/orchestrator/runtime/routes/afterCapability.ts) 遇审批拒绝/取消直接结束；其它正常工具结果经 [`delegationBoundary`](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/delegationBoundary.ts) 通知、检查中断并走现有上下文压缩，然后回 Supervisor。执行前可纠正错误和运行异常另有现行出口。 | 不新增恢复路径，不改变结算、压缩、取消及错误语义。审批暂停/批准仍作用于同一原生调用。Once 的正常结果也不绕过结算边界。 |
| Supervisor 处理结果 | [`review_current`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/reviewCurrentTool.ts) 才能按当前计划项的有效交付将其标为完成；或继续补做、调整计划、回复。 | Plan 保持现行验收规则。Once 从本次调用的明确来源和结果进入同一 Supervisor 回复，不能验收、调整或推进旧计划；无交付按既有结果反馈，不能拿旧计划成果补成成功。 |
| 最终回复和附件 | [`replyDeliverables.ts`](../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables.ts) 目前按本轮已完成计划项选附件。 | Plan 原样保留；Once 只取本次已配对结果的结构化附件，仍写到现有回复结构，不为拿附件伪造完成的计划项，也不改客户端读取方式。 |

**需要特别拆开的是 `runSupervisorState.runId` 的两个用途。** [`readSupervisorMode`](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/input.ts) 用它判断首次进入还是回程，Root 的回复与[可纠正错误出口](../../../packages/pet-agent/src/agent/orchestrator/runtime/capabilityError.ts) 也会盖这个标记。Once 不能借用这些通用写回去改旧计划的归属。建议把「首次进入/本次委派回程」作为现有图交接传入的本轮事实（回程可用本次已配对的结构化结果），只在现有 Plan 路径写计划快照。Once 的正常回复、无交付、可纠正错误和取消都要对比完整旧快照，不能只比较 `plan` 数组。

**压缩保留本次待交付的调用和结果。** [现有压缩器](../../../packages/pet-agent/src/agent/orchestrator/contextCompaction.ts) 对未完成计划项按 ID 保留证据。Once 没有计划项 ID；如果回程触发压缩，仍须让本次已经结算的调用与结果成对保留到回复完成。通过现有压缩入口保护这一次调用，不新增判断阈值，也不为保留结果造一个计划项。

代码层面先做这条链路所需的收口，不顺手改 `review_current` 的验收条件、预算上限、附件协议或全局消息反推（[另案 #1127](https://github.com/pinpawo/pinpawo-agent/issues/1127)）。不增加调度 middleware、兼容分支或第二套状态机。如果交接必须新增持久状态才能成立，先把原因带回评审，不默默加一个新字段。

## 推进计划

### PR 1：先落实 Supervisor 的结构提案

从当时的 `main` 单独起实现 PR，不复用已关闭的分支，不改 Entry 的工具和路由。

1. **先落实工具和状态边界。** 保留[现有 Supervisor runner](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner.ts)，明确现有计划工具的输入、原生 Command 及可写字段，并给 Once 增加 `submit_work`。用现有 Plan 路径收敛选择和委派，把选项从 Root 执行器移到 Supervisor 工具，把工具交接从 middleware 移出。先对照旧 Plan 回程和状态写入。
2. **再验证同一结构可执行独立项。** 在同一个实现 PR 内，测试从 runner 入口传本轮目标和 Once 标记，真实 Supervisor 先调用 `submit_work`，再明确选择并用同一个工具执行、返回。此处验证的是结构，生产入口仍不注册 `delegate_once`；不得靠绕开 Supervisor 或加一套临时接口通过验收。

合并门槛：

1. **计划路径：** 用真实 Supervisor 路径执行当前项并验收；确认原顺序和交付保留。显式选后续计划项不能执行。
2. **独立路径：** 留一个未完成的旧计划，让 Supervisor 用 `submit_work` 提交两个独立候选，显式选第二项。只执行第二项，旧计划、状态和原顺序不变，结果从现有回程交付。越界或缺少选择时没有工具副作用。
3. **审批回归（不改审批）：** 若第二项的内部工具触发审批，沿用[现有 LangGraph 审批链路](review.md)恢复同版本的内部暂停点。确认不回查双队列、不重新委派，实际动作仅发生一次，旧计划未动。不能把测试直接向 ToolNode 注入任务当作双队列验收。
4. **回程对照：** 同一个 Plan 用例，对比改造前后按顺序发生的状态变化：Capability 返回时只写调用结果、计数和授权；Root 先结算；Supervisor 验收才推进计划。覆盖无交付、可纠正错误、审批拒绝/取消和压缩被触发。不能只对最终文本做断言。
5. **Once 不写计划：** 对比旧快照的 `runId`、目标、调整目标、项 ID、顺序和状态，在成功、无交付及异常路径都不得改变。让 Plan 和 Once 各产出一个真实附件，验证最终回复只带对应来源的附件，消息、工具事件与外层 API 的形状保留。跑 Agent 回归和相关 eval；脚本模型与真实模型结果分开报告。

### PR 2：Supervisor 结构合并后，再接 Entry 的 Once 入口

Entry 的 `delegate_once({ objective })` 只把目标交给 Supervisor。按[入参来源](#delegate-argument-origin)由 Supervisor 在现有循环调用 `submit_work` 再委派，复用 PR 1 的工具与回程；不另外加参数生成节点。实测 Entry 路由至工具开始的耗时，区分模型轮次和实际执行耗时。直接回答、`plan_request`、`continue` 保持现有职责。真实模型 eval 要覆盖一次执行、原计划继续、多步新计划、拒绝或取消审批，验证已有 Reviewer 场景也能经过明确的入口和正常回程。

验收两个方向各一次：在第一项工作仍在执行时发出显式打断。记录旧 run 结算与新 run 进入 Entry 的先后；确认 Once 不被自动续跑，切换不替旧计划验收，新计划不拿旧调用当验收依据。另用普通新消息验证不会触发立即取消。

补一个跨轮附件回归：Plan run A 在验收前已返回文件 A，显式打断后 Once run B 交付文件 B；再显式 `continue` 同一计划项，run C 用 A 的返回结果验收而不重跑。B 的回复只带文件 B，文件 A 留在 A 的原调用记录；按现有本轮附件规则，C 不自动重挂文件 A。验收只推进这一个计划项。

- **打断与原生审批同时发生：** 复用 Host 的现有回归。若旧 run 已留下审批，审批仍关联原 dispatch；下一条同 Session 输入等待，不跳过审批，也不重复执行。此项只验证既有边界，不改审批机制。

上线前在测试 Host 走完整链路。若要切换仍有旧版待审批的 Host，先确认并处理它们，不假设旧版等待现场能由新版本续跑。

相关设计：[Root、Supervisor 与 Capability 的状态与交接](run-scoped-supervisor-session.md)。
