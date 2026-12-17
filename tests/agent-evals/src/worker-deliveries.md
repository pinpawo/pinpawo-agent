# Worker 是否需要历史交付目录

2026-12-18，基于 `b45ecdcd`，使用 `deepseek-v4.1-flash` 和服务端默认温度。只在评测中调整 Worker 输入。

**这些任务没有显示出常驻目录的必要性。** C 组删除整段后，首轮输入平均减少 29.5%，精确交付比 A 少 1 次，满足交付和工具调用两项要求的轮次比 A 多 2 次。建议优先考虑移除默认目录，保留结果数据和状态。单一模型、小样本和合成历史不足以证明两种方案等效。

## 试验范围

[评测](worker-deliveries.ts)通过真实的 Capability 执行器和 Worker 子图运行。每次给三组相同的任务、历史和随机编号，使用独立检查点，直接给 Worker 的输出打分。没有 Supervisor 转述答案或代为补齐。三组使用生产消息视图，跨轮派发以 `previous_execution` 呈现，本轮已配对的执行保留原生工具消息。

| 组 | 当前委派 ID 和目录 | 历史交付说明 |
| --- | --- | --- |
| A | 保留 | [当前原文](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.ts#L108)，包含查找原生 ToolMessage 的指示 |
| B | 保留相同字段和值 | 复用有关证据，核实缺失或过期信息，历史结果不能证明当前任务已完成 |
| C | 从系统提示中移除 | 删除整个 `delegation-deliveries` 段，保留通用任务边界、能力说明和消息正文 |

C 同时去掉了说明、目录和当前委派 ID，比较结果反映整段的净效果。三组都保留[通用提示](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts#L7)里关于补做时复用交付的指导。评测中仍计算目录，用于核实实际输入。没有测量删除目录生成代码的运行时间。

## 主实验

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

## 对近期改动的审查

范围为 `f82e74e6` 至 `b45ecdcd`。这几次改动没有修改三个角色的系统模板。以下按建议处理顺序列出。

1. **先精简 Worker 历史交付段。** [目录](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts#L16)把结果里已有的 ID 和任务再次放入系统提示，旧文案仍让 Worker 找原生 ToolMessage。目录按 run 和调用 ID 取对，[展示层](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts#L46)要求相邻。用合成的「调用、用户插话、回执」验证，目录有 1 条，模型可见结果为 0 条。这里只验证了异常输入。若采用 C，需同步调整[预算评测的身份匹配](budget-handoff-evaluation.ts#L309)，目前它在系统文本里查当前委派 ID。可改用 briefing 的委派元数据。系统内部执行身份、证据来源和失败状态要保留。
2. **简化 briefing 的传递。** [Worker 选择器](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts#L14)先追加 briefing，按诊断里的 ID 数量切回历史。[视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/selection.ts#L37)再次拆分和拼接，[续跑中间件](../../../packages/pet-agent/src/subagent/continuation.ts#L38)随后拆下末条插入私有历史。建议单独传递 briefing，在组装输入时确定顺序。保留原始记录与模型视图的分离，原始记录仍用于[工具 ID 防冲突和检查点](../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution/runner.test.ts#L448)。
3. **收窄 Supervisor 的历史示范。** [入口回放](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts#L8)最多四个完整 run，单次委派也可能看到计划调整和验收示范，当前[工具绑定](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts#L76)却不提供这些操作。可对照只回放与当前模式相容的整轮示范。应保留提交和派发的配对，[早先实验](delegate-once-views.md#强化提交回执前的四组对照)中提前派发尝试从 21/36 降至 0/36，视图同时有多处调整。
4. **去掉重复指令，保留状态和边界。** [提交回执](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts#L13)中第一句与 `executionStatus` 重复，第二句解释如何启动执行。此前强化前后 72/72、71/71 次成功提交都立即派发，未证明重复强调有收益。保留[历史回放去掉实时提示](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts#L6)的处理。原有 [Entry 提示](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt.ts#L27)重复角色职责并点名未绑定工具，[Worker 通用提示](../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts#L13)要求所有文件引用行号，对 PDF 和只答编号的任务过于绝对。上述文案尚未逐项对照。
