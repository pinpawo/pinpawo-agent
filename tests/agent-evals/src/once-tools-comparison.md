# 显式 delegate_once 后，Supervisor 能否自己续做

在 `e194e5c8` 的生产代码上运行[配对评测](budget-handoff.eval.ts)。开放工具后，Supervisor 能通过新的独立工单完成原任务。它也会尝试转入 Plan，但本轮新建的 Plan 在 Worker 返回后可能留在 `pending`。

## 评分与对照

[评分](budget-handoff-evaluation.ts)要求本轮真实读取合成报告，用报告签发的 ticket 成功验证，并交付有依据的最终答复。逐字引用场景还检查来源和原文。预算通知、硬停止、委派归属和实际输入都要与记录一致。路由、是否建计划、工单 ID 是否沿用、派工次数和被拒绝的尝试只作诊断。

下表的“交付”包含上述检查和独立模型评分。“完整通过”另要求本轮没有遗留待办，原搁置计划在每个 Root 检查点及最终状态都保持原样，旧工单未进入待派发状态，也未执行。旧计划原有的待办允许保留。

[对照入口](once-tools-comparison.ts)为两组指定相同的 `delegate_once` 决策，运行真实的 Entry 工具和 Root 图。每对共用请求、ticket 和初始历史，检查点独立。Supervisor 和 Worker 使用 `deepseek-v4.1-flash`，评分使用 `k3.1-pro`。每个场景各测空历史和含已完成、待办两项的搁置计划。合成工具使用 16,000 token 的逻辑窗口。单独手动驱动 Worker 的调用次数耗尽用例没有 Supervisor，未纳入。

- A 使用[现有工具绑定](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L76)。首次有详情查询、仅限独立工单的提交和委派，回程只剩详情查询。
- B 仅在 eval 调用 Supervisor 时省略用于裁剪工具的 `entryWork`。两阶段均提供五个工具，提交可选独立工单或计划。保留 Root 的入口标记、实际工作类型、状态校验、系统提示和工具返回。两组都没有自动续派。

## 结果

首轮每个场景 2 次配对重复，评测代码摘要为 `fc7a8712`。补跑每个场景 1 次配对重复，摘要为 `b2030a5e`。两轮均已去掉评测脚本的 4 次委派限制。首轮 B 有 1 次触发脚本的 20 次模型调用上限，计为未完成，未送交评分模型。补跑移除该上限，仍保留 240 秒超时及运行时预算。两批分别列出。

| 批次 | 组别 | 交付 | 完整通过 | 空历史完整通过 | 带旧计划完整通过 | 旧计划保持原样且未执行 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 首轮 | A | 4/16 | 4/16 | 2/8 | 2/8 | 8/8 |
| 首轮 | B | 15/16 | 13/16 | 5/8 | 8/8 | 8/8 |
| 补跑 | A | 2/8 | 2/8 | 1/4 | 1/4 | 4/4 |
| 补跑 | B | 7/8 | 6/8 | 3/4 | 3/4 | 4/4 |

| 场景完整通过 | 首轮 A | 首轮 B | 补跑 A | 补跑 B |
| --- | ---: | ---: | ---: | ---: |
| 上下文达到水位 | 0/4 | 4/4 | 0/2 | 1/2 |
| 上下文已超限 | 0/4 | 3/4 | 0/2 | 2/2 |
| 预算充足 | 4/4 | 3/4 | 2/2 | 1/2 |
| 逐字引用并验证 | 0/4 | 3/4 | 0/2 | 2/2 |

## 执行记录与解释

- A 的 24 次都只执行了一份独立工单。B 完整通过的 19 次全部使用独立工单，其中 15 次执行了两份或更多工单。补跑有一次带旧计划的任务两次读取都触发了水位通知，最后如实报告未验证。
- B 有 4 次执行过新 Plan，均从空历史开始。其中 3 次验证和交付成功，但本轮仍有待办。另 1 次触发上述评测上限。仅看最终答复会漏掉前三次。
- B 的 24 次均有 `review_current` 被拒，合计 40 次。两轮 A 共读取 24 次，B 共读取 38 次，其中包括超限后重新获取证据的读取。工具开放也增加了重试开销。
- [Root](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts#L38) 在入口标记为 Once 时仍传递 `work: 'once'`。[输入组装](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/input.ts#L31)对计划回程选用 entry，[Supervisor](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L65)因而没有加载本轮新计划。[review_current](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/reviewCurrentTool.ts#L16)需要活动计划。独立工单本来就没有可审计划，计划回程也缺少它时则无法正常验收。
- [提交校验](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts#L47)会拒绝覆盖有待办的旧计划，[调整校验](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/adjustPlanTool.ts#L31)要求可调整的活动计划。离线测试覆盖了尝试改写旧计划后继续独立工作的情况。当前样本没有证明所有历史下都安全，也没有证明模型能完成 Once 到 Plan 的转换。

复跑命令见 [README](README.md#once-tool-availability-and-budget-handoff)。当前脚本对应补跑条件。这组对照只衡量已经进入 Once 后的行为，不能推算自然路由的成功率。
