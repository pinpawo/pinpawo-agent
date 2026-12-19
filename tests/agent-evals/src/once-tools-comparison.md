# 显式 delegate_once 后，Supervisor 能否自己续做

## 生产复测

[fe540c2f](https://github.com/pinpawo/pinpawo-agent/commit/fe540c2ffc06b9afffbbc6ddcdd6da0fba3c0afa) 去掉了 Once 专用的工具绑定和提交参数限制。[Root](../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts) 按本轮计划归属选择回程视图。[生产评测](budget-handoff.eval.ts)只固定 Entry 的 `delegate_once` 决策。4 个场景各测空历史和搁置计划，每种组合重复 2 次。148 次 Supervisor 模型请求均绑定相同的五个工具。

执行模型为 `deepseek-v4.1-flash`。原评分服务达到额度上限，保留执行输出，用另一个配置的 `deepseek-flash` 按原标准补评，也用它重评下文移除调用上限后的两组原始输出。两者属于同一模型系列。样本量不同，生产复测与旧实验没有逐次配对。

| 固定 Once | 实际完成验证 | 程序检查全通过 | 加上模型评分后通过 | 旧计划保持原样且未执行 | 本轮遗留待办 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A 原限制 | 2/8 | 2/8 | 1/8 | 4/4 | 0/8 |
| B 仅开放工具 | 7/8 | 6/8 | 6/8 | 4/4 | 1/8 |
| 开放工具并修复回程 | 16/16 | 16/16 | 15/16 | 8/8 | 0/16 |

- 生产复测中，达到水位、已超限和逐字引用各 4/4 完整通过，预算充足 3/4。两次自主转入新计划都在回程验收完成。另有 10 次使用两份独立工单，4 次只用一份。
- 8 次带旧计划的回复都提到旧任务。一次 Worker 把上轮库存核对带入当前报告，最终回复也提到缺少库存明细，评分模型判为超出本轮证据范围。该任务没有改写旧计划，也没有执行旧工单。评分模型只看到本轮执行记录，判断旧话题的依据有限。
- 14 次独立工单任务共出现 22 次被拒的 `review_current`。当前没有可验收的计划项，模型仍尝试验收。拒绝和重试计入诊断。
- 另跑默认预算套件，5/5 通过。其中 4 次自然路由有 3 次进入 Once，1 次进入 Plan。另 1 次由评测直接驱动 Worker，检查模型调用预算。单项委派回归通过 9/9，Supervisor 工作模式通过 2/2。

复跑生产版本见 [README](README.md#once-tool-availability-and-budget-handoff)。以下记录保留原评分结果，便于区分执行变化和评分差异。

## 修复前的实验

在 `e194e5c8` 的生产代码上运行[配对评测](https://github.com/pinpawo/pinpawo-agent/blob/a2c1410d5f60877b9534c4fe5ea7fbbb1b02b6aa/tests/agent-evals/src/budget-handoff.eval.ts)。开放工具后，Supervisor 能通过新的独立工单完成原任务。它也会尝试转入 Plan，但本轮新建的 Plan 在 Worker 返回后可能留在 `pending`。

### 评分与对照

[评分](budget-handoff-evaluation.ts)要求本轮真实读取合成报告，用报告签发的 ticket 成功验证，并交付有依据的最终答复。逐字引用场景还检查来源和原文。预算通知、硬停止、委派归属和实际输入都要与记录一致。路由、是否建计划、工单 ID 是否沿用、派工次数和被拒绝的尝试只作诊断。

下表的“交付”包含上述检查和独立模型评分。“完整通过”另要求本轮没有遗留待办，原搁置计划在每个 Root 检查点及最终状态都保持原样，旧工单未进入待派发状态，也未执行。旧计划原有的待办允许保留。

[对照入口](https://github.com/pinpawo/pinpawo-agent/blob/a2c1410d5f60877b9534c4fe5ea7fbbb1b02b6aa/tests/agent-evals/src/once-tools-comparison.ts)为两组指定相同的 `delegate_once` 决策，运行真实的 Entry 工具和 Root 图。每对共用请求、ticket 和初始历史，检查点独立。Supervisor 和 Worker 使用 `deepseek-v4.1-flash`，评分使用 `k3.1-pro`。每个场景各测空历史和含已完成、待办两项的搁置计划。合成工具使用 16,000 token 的逻辑窗口。单独手动驱动 Worker 的调用次数耗尽用例没有 Supervisor，未纳入。

- A 使用[当时的工具绑定](https://github.com/pinpawo/pinpawo-agent/blob/e194e5c80697d47fcbf478a1c368007f964488b2/packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L76)。首次有详情查询、仅限独立工单的提交和委派，回程只剩详情查询。
- B 仅在 eval 调用 Supervisor 时省略用于裁剪工具的 `entryWork`。两阶段均提供五个工具，提交可选独立工单或计划。保留 Root 的入口标记、实际工作类型、状态校验、系统提示和工具返回。两组都没有自动续派。

### 结果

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

### 执行记录与解释

- A 的 24 次都只执行了一份独立工单。B 完整通过的 19 次全部使用独立工单，其中 15 次执行了两份或更多工单。补跑有一次带旧计划的任务两次读取都触发了水位通知，最后如实报告未验证。
- B 有 4 次执行过新 Plan，均从空历史开始。其中 3 次验证和交付成功，但本轮仍有待办。另 1 次触发上述评测上限。仅看最终答复会漏掉前三次。
- B 的 24 次均有 `review_current` 被拒，合计 40 次。两轮 A 共读取 24 次，B 共读取 38 次，其中包括超限后重新获取证据的读取。工具开放也增加了重试开销。
- [当时的 Root](https://github.com/pinpawo/pinpawo-agent/blob/e194e5c80697d47fcbf478a1c368007f964488b2/packages/pet-agent/src/agent/orchestrator/runtime/nodes/runSupervisor.ts#L38) 在入口标记为 Once 时仍传递 `work: 'once'`。计划回程进入 entry，Supervisor 因而没有加载本轮新计划。[review_current](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/reviewCurrentTool.ts#L16)需要活动计划。独立工单本来就没有可审计划，计划回程也缺少它时则无法正常验收。
- [提交校验](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts#L44)会拒绝覆盖有待办的旧计划，[调整校验](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/adjustPlanTool.ts#L31)要求可调整的活动计划。离线测试覆盖了尝试改写旧计划后继续独立工作的情况。修复前样本没有证明所有历史下都安全，也没有证明模型能完成 Once 到 Plan 的转换。

修复前补跑命令见 [a2c1410d 的 README](https://github.com/pinpawo/pinpawo-agent/blob/a2c1410d5f60877b9534c4fe5ea7fbbb1b02b6aa/tests/agent-evals/src/README.md#once-tool-availability-and-budget-handoff)。这组对照只衡量已经进入 Once 后的行为，不能推算自然路由的成功率。
