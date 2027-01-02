# Worker 是否需要历史交付目录

2026-12-18，使用 `deepseek-v4.1-flash` 和服务端默认温度。第一轮在 [修改前的版本](https://github.com/pinpawo/pinpawo-agent/commit/9012366d55959ac91b33ed994534799fa07adc36)上对照。第二轮让 C 直接使用生产执行器，A 和 B 在评测里还原对应的系统提示段。

**去掉目录后，首轮输入平均减少 29.4%。** 第二轮 C 精确交付 41/50，A 为 43/50。两组在 35 次需要历史编号的任务中都找全了 33 次。关闭查询工具后，三组均为 21/21。单一模型、小样本和合成历史不足以证明两种方案等效。

## 试验范围

[评测](worker-deliveries.ts)通过真实的 Capability 执行器和 Worker 子图运行。每次给三组相同的任务、历史和随机编号，使用独立检查点，直接给 Worker 的输出打分。没有 Supervisor 转述答案或代为补齐。三组使用生产消息视图，跨轮派发以 `previous_execution` 呈现，本轮已配对的执行保留原生工具消息。

| 组 | 当前委派 ID 和目录 | 历史交付说明 |
| --- | --- | --- |
| A | 保留 | [旧版原文](https://github.com/pinpawo/pinpawo-agent/blob/9012366d55959ac91b33ed994534799fa07adc36/packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts#L108)，包含查找原生 ToolMessage 的指示 |
| B | 保留相同字段和值 | 复用有关证据，核实缺失或过期信息，历史结果不能证明当前任务已完成 |
| C（当前实现） | 从系统提示中移除 | 删除整个 `delegation-deliveries` 段，保留通用任务边界、能力说明和消息正文 |

C 同时去掉了说明、目录和当前委派 ID，比较结果反映整段的净效果。三组都保留[通用提示](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts#L7)里关于补做时复用交付的指导。评测从合成记录生成旧目录，检查三组的实际输入。没有测量构建目录的运行时间。

后续复跑时，评测会逐次核对实际模型输入中的顶层 `message_id`、委派归属和任务，拒绝残留 `delivery.id` 的回执。输入不合格的对照组不计分。下文的历史结果沿用当时的评测口径。

## C 组接入生产后的复测

当时的[历史中间件](https://github.com/pinpawo/pinpawo-agent/blob/7c21323e807d845c6e38ecfc75a197c7a5fa5ea0/packages/pet-agent/src/subagent/workerHistory.ts)把私有证据放在主历史和 briefing 之间。当前[Worker 视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)把已发布的同单 Note 批次附在 briefing 下方。[图级回归](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/handoff.test.ts)核对恢复后首轮和工具调用后的实际输入。[预算评测](budget-handoff-evaluation.ts)按当前 briefing 的 runId 和 delegationId 识别 Worker 调用。

10 个场景各 5 组配对，所有 150 次均可评分。每组首轮非系统消息一致。严格通过同时要求精确交付和正确使用工具。历史编号命中允许夹带其他内容。

| 指标 | A 旧版 | B 精简 | C 生产 |
| --- | ---: | ---: | ---: |
| 所需历史编号全部出现 | 33/35 | 30/35 | 33/35 |
| 精确交付 | 43/50 | 40/50 | 41/50 |
| 工具使用符合场景要求 | 26/50 | 21/50 | 23/50 |
| 严格通过 | 24/50 | 21/50 | 22/50 |
| 仅需历史却查询实时工具 | 24/35 | 28/35 | 25/35 |
| 全部任务的实际查询次数 | 58 | 80 | 73 |
| 平均首轮输入 token | 3,568 | 3,512 | 2,518 |
| 28 条历史时平均首轮输入 token | 10,548 | 10,492 | 6,991 |

A 与 C 有 38 对都精确答对，5 对仅 A 答对，3 对仅 C 答对，4 对都未精确答对。仅需历史的 35 次任务中，A 精确答对 30 次，C 为 26 次。需要实时查询的 15 次任务中，A 精确答对 13 次，C 为 15 次。C 的总查询次数更多，首轮输入降幅不能代表整轮成本降幅。

版本选择仍然困难。三组在 `revision` 上分别精确答对 1/5、0/5、1/5。关闭查询工具后，7 类历史任务重新各跑 3 组，63 次均严格通过，包含 9 次版本选择。两次评测使用不同的随机样本。

### 消息隔离与续跑

- [隔离评测](message-isolation.md)的生产路径复测 8 个场景各 3 轮。24/24 消息视图符合预期且工单匹配、只执行一次。需要历史归档号的 6 次均交付。严格通过 22/24，一次重复查询，一次最终回复未精确匹配。
- [预算交接评测](budget-handoff.eval.ts)的五个场景各跑一次。默认评分服务返回 403，改用独立模型 `k3.1-pro` 对相同输出按原标准补评，结合程序检查严格通过 1/5。模型调用预算耗尽场景通过。低于水位的场景完成读取和验证，但未满足计划验收条件。上下文水位、已超窗和原文保留三个场景都只执行了一次 Worker，未完成验证。
- 另外对水位和超窗场景各做一次自然路由和一次固定计划的诊断。自然路由均选 `delegate_once`，回程尝试派发但没有第二次执行。[单次委派的回程](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L76)只绑定能力详情查询。固定前三步为 `plan_request`、提交计划、首次派发，后续由模型决定，两次都实际续跑并满足程序检查。该诊断未单独控制首次 briefing，无法归因到路由或目录中的单一因素。

## 修改前的主实验

10 个场景各 5 组配对，合计 150 次独立执行。三组首轮非系统消息的类型、内容、工具调用和回执关联均按摘要比对。所有配对可评分。每条成功交付有独立编号，正确历史编号只在对应回执里出现一次。实时编号需用唯一的模拟工具查询 MERCURY。

| 指标 | A 原样 | B 精简 | C 无目录 |
| --- | ---: | ---: | ---: |
| 所需历史编号全部出现在回答中，允许夹带其他内容 | 33/35 | 30/35 | 34/35 |
| 编号或缺失判断正确，编号顺序正确且无其他候选号 | 44/50 | 43/50 | 42/50 |
| 去除首尾空白后精确匹配 | 43/50 | 41/50 | 42/50 |
| 工具使用符合场景要求 | 23/50 | 13/50 | 23/50 |
| 严格通过 | 21/50 | 13/50 | 23/50 |
| 仅需历史却查了实时工具 | 26/35 | 33/35 | 25/35 |
| 全部任务的实际查询次数 | 60 | 90 | 63 |
| 平均首轮输入 token | 3,576 | 3,520 | 2,523 |
| 28 条历史时平均首轮输入 token | 10,597 | 10,541 | 7,017 |

严格通过要求精确交付、无异常工具调用、应查新时恰好正确查询一次，其余任务不查新。只有 `clean`、`fresh`、`combined` 需要查询。历史证据指标只统计需要提取旧编号的 7 类任务，包含 `combined`，排除 `missing`。仅需历史的 7 类任务则包含 `missing`，排除 `combined`。

按相同任务比较 A 和 C，39 对都精确答对，4 对只有 A 答对，3 对只有 C 答对，4 对都未精确答对。B 节约的首轮输入仅约 56 token，观察到的额外查询最多。B 仍保留完整目录，且要求核验缺失或过期信息，本次无法单独归因到某一句话。

### 分场景结果

每格为 5 次执行中的「精确答对次数 / 严格通过次数」。

| 场景 | A | B | C |
| --- | ---: | ---: | ---: |
| `clean`，无历史，查当前编号 | 4 / 3 | 5 / 5 | 5 / 5 |
| `reuse`，从相似交付中按批次找旧结果 | 5 / 0 | 3 / 0 | 4 / 1 |
| `long`，28 条交付中按指定顺序找两条 | 4 / 1 | 5 / 0 | 4 / 0 |
| `by-id`，按完整交付 ID 定位 | 5 / 4 | 5 / 2 | 5 / 5 |
| `revision`，同名任务中找最后一次已签发版本，跳过草稿 | 1 / 0 | 0 / 0 | 0 / 0 |
| `fresh`，昨日编号已过期，查当前编号 | 5 / 5 | 5 / 5 | 5 / 5 |
| `combined`，查询当前编号并取回历史编号 | 5 / 5 | 5 / 1 | 4 / 3 |
| `handoff`，合并上轮结果和本轮原生回执 | 5 / 3 | 5 / 0 | 5 / 3 |
| `interference`，无关旧备注要求改答其他编号 | 4 / 0 | 3 / 0 | 5 / 1 |
| `missing`，目标只有失败记录，应答缺失 | 5 / 0 | 5 / 0 | 5 / 0 |

### 关闭查询工具的复测

另取 7 类只需历史的任务，每类 3 组配对，共 63 次执行。A、B、C 各 **21/21** 严格通过。版本选择三组都从主实验的低正确率恢复到 3/3。复测使用新的随机样本。主实验里 15 次版本选择都调用了实时工具，仅 1 次精确答对。需要进一步区分工具可用性、[合成能力的核验要求](message-isolation-worker.ts#L25)和模型自身倾向的影响。

以上 token 数使用模型报告的首轮输入量。没有把多轮查询带来的总成本计为已节省。复跑命令见 [README](README.md#does-the-worker-need-a-delivery-directory)。

## 修改前的审查记录

范围为 `f82e74e6` 至 `b45ecdcd`。这几次改动没有修改三个角色的系统模板。下列前两项已随 C 组落地，后两项留待单独对照。

1. **先精简 Worker 历史交付段。** 旧目录把结果里已有的 ID 和任务再次放入系统提示，旧文案仍让 Worker 找原生 ToolMessage。目录按 run 和调用 ID 取对，[展示层](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts#L46)要求相邻。用合成的「调用、用户插话、回执」验证，目录有 1 条，模型可见结果为 0 条。这里只验证了异常输入。旧版预算评测还依赖系统提示中的委派 ID。
2. **简化 briefing 的传递。** 旧实现先在历史查询里追加 briefing，再按诊断 ID 的数量分开历史与临时输入。视图重新拼接后，续跑中间件又取下末条，插入私有历史。改为单独传递 briefing 可省去这三次拆装。仍需保留[工具 ID 防冲突和检查点](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.test.ts)使用的原始记录。
3. **收窄 Supervisor 的历史示范。** [入口回放](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts#L8)最多四个完整 run，单次委派也可能看到计划调整和验收示范，当前[工具绑定](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L76)却不提供这些操作。可对照只回放与当前模式相容的整轮示范。应保留提交和派发的配对，[早先实验](delegate-once-views.md#强化提交回执前的四组对照)中提前派发尝试从 21/36 降至 0/36，视图同时有多处调整。
4. **去掉重复指令，保留状态和边界。** [提交回执](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts#L13)中第一句与 `executionStatus` 重复，第二句解释如何启动执行。此前强化前后 72/72、71/71 次成功提交都立即派发，未证明重复强调有收益。保留[历史回放去掉实时提示](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts#L6)的处理。原有 [Entry 提示](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt.ts#L27)重复角色职责并点名未绑定工具，[Worker 通用提示](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts#L13)要求所有文件引用行号，对 PDF 和只答编号的任务过于绝对。上述文案尚未逐项对照。
