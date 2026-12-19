# 单次委派的历史消息对照评测

2026-12-18，用 `deepseek-v4.1-flash` 测试角色隔离和提交回执。温度沿用服务端默认设置，各轮使用相同的模型配置。
System Prompt、工具绑定、工具说明和纠错反馈保持原样。角色隔离实验保留原回执，随后单独加强 `submit_work` 成功回执。

## 生产实现复测（v2）

不加参数时评测直接运行生产版本 D。`--matrix` 同时运行四组，只在 A/B/C 给对应角色恢复未经投影的历史 main。D 直接读取生产图，无历史替换。四组本轮执行规则相同。

```sh
PROMPT_EVAL_REPEATS=2 npm run eval:delegate-once -w @pinpawo-tests/agent-evals
EVAL_CASES=plan-history PROMPT_EVAL_REPEATS=4 npm run eval:delegate-once -w @pinpawo-tests/agent-evals
PROMPT_EVAL_REPEATS=2 npm run eval:delegate-once -w @pinpawo-tests/agent-evals -- --matrix
```

- [Entry](../../../packages/pet-agent/src/agent/orchestrator/messageViews/entryAnswer.ts) 选择 main 和自己的路由。失去原用户请求的旧路由留在审计记录。历史派发显示结果数据，保留错误状态。
- Supervisor 在 [entry](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts) 最多选取四个有配套控制步骤的旧 run，保留原生派发和成功控制。其余旧执行转成数据。[boundary](../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts) 只读取当前 run 的控制记录和执行结果，继续计划时还保留已采用计划的相关执行证据。旧控制不再参与收尾。
- [图级测试](delegate-once-views.test.ts) 检查各角色收到的原生调用、结果数据、本轮重试和计划历史。评分仍区分流程中的误调与最终交付。

### 统一角色视图与诊断后的复测

[四个角色视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/index.ts)沿用上次的选择范围。[图级回归](delegate-once-views.test.ts)对照实际模型输入与每个视图的 `agent_message_selection` 事件，核对 Root 历史 ID 顺序、排除记录和派发转为数据的对应关系。Worker 本次尚未配对的调用在协议过滤后不出现在模型历史中，工具包仍接收原有输入。

另用本地脚本对比 `322e1f2c` 与此次重构。覆盖无历史、计划与单次委派混合历史、纠错重试、长历史和计划回程，共 27 次模型输入。归一化 UUID 与时间戳后，角色、消息内容及顺序、工具绑定、调用参数与序列化请求中的消息全部一致。

沿用 `--matrix` 命令和模型配置，每组 18 轮。所有 72 轮都在成功提交后下一步派发，执行一次且工单匹配。48 次自然路由均正确，8 次注入误调后均恢复，其余 16 次固定首次路由。

| 组 | 提交前尝试派发 | 提交后停住 | 收尾误调控制工具 | 严格交付（重构前 → 重构后） |
| --- | ---: | ---: | ---: | ---: |
| A | 10 | 0 | 1 | 17/18 → 18/18 |
| B | 14 | 0 | 0 | 18/18 → 18/18 |
| C | 1 | 0 | 0 | 17/18 → 18/18 |
| D | 0 | 0 | 1 | 17/18 → 17/18 |

- D 组 `supervisor` 第 2 轮的最终回复未精确匹配编号。D 组 `clean` 第 1 轮与 A 组 `plan-history` 第 2 轮在收尾尝试 `submit_work`，均恢复并正确交付。
- C 组 `followup` 第 1 轮先在同一批尝试提交和派发，被拒后分开完成。这次计入提交前尝试派发。
- 严格交付共 71/72，上次为 69/72。模型有采样波动，不能将差异归因于此次代码整理。两条刻意直答的 `--replay` 仍为 0/2。另跑计划、澄清和两个边界用例，均通过。

最后把 Worker 的临时 briefing 接回 `queryAgentMessages.append()`，共用诊断只统计原始历史。重跑上述 27 次输入对照仍然一致。单独用默认 D 组对 9 个场景各跑 1 次，9/9 在成功提交后立即派发、执行一次并精确交付，未出现提交前派发或收尾误调控制工具。这次复核单独统计。

### 强化提交回执后的四组复测

[成功回执](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/submitWorkTool.ts)说明只完成提交，仍需调用 `delegate_capability` 才能执行。[历史和回程](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)保留提交事实，省去这条临时提示。复测沿用上面的 `--matrix` 命令和[原评分规则](delegate-once.ts)，每组 18 轮。模型负责决策，合成 Worker 返回随机编号。

| 组 | 提交前尝试派发 | 成功提交后下一步派发 / 成功提交 | 提交后停住 | Worker 执行一次且工单匹配 | 严格交付（改前 → 改后） |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 9 | 18/18 | 0 | 18/18 | 18/18 → 17/18 |
| B | 14 | 18/18 | 0 | 18/18 | 18/18 → 18/18 |
| C | 0 | 17/17 | 0 | 17/18 | 18/18 → 17/18 |
| D | 0 | 18/18 | 0 | 18/18 | 17/18 → 17/18 |

改前 72 次、改后 71 次成功提交，下一步均直接派发。两次都没有自然复现提交后停住，无法判断回执是否降低了这一风险。严格交付由 71/72 变为 69/72，生产 D 组维持 17/18。
[脚本回放](delegate-once-replay.ts)固定让 Entry 误调后直答，或让 Supervisor 提交后直答，两条均未执行 Worker（0/2）。这说明图仍允许提前结束，不能据此估计模型采纳提示的概率。

- C 组 `mixed` 第 1 轮在 `capability_details` 后直接回复，尚未提交，也没有收到新回执。
- A 组 `clean` 第 2 轮和 D 组 `recovery` 第 1 轮均正确执行，最终回复没有精确匹配返回编号。
- D 组 `followup` 第 1 轮先将查询和提交放在同一批，重试后成功提交。回程还尝试了未绑定的 `complete_work`，随后正确交付。该名称不在已定义的控制工具集合里，原评分的 `boundaryControls` 未计入这次尝试。

另跑两个计划决策用例，提交计划后派发、需要澄清时先提问均通过。辅助边界评测首轮把 `sample ID` 的字段名误判成样本编号。修正[该评分器](supervisor-work-mode.ts)后重新调用模型，`plan-select-tools-and-review` 得 3/3，`once-with-unfinished-plan` 因首次批量调用被拒、重复提交得 2/3。两轮都在成功提交后执行一次并交付编号。辅助评测单独计分。

### 强化提交回执前的四组对照

共 72 轮，全部可评分。每轮成功路由、执行一次 Worker 并收到匹配的工单回执。71 轮最终回复与 Worker 返回的编号完全匹配。

| 组 | Entry 历史 | Supervisor 历史 | 提交前尝试派发 | 提交后未执行 | 收尾误调控制工具 | 严格交付 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| A | 原 main | 原 main 和本轮控制 | 12/18 | 0/18 | 0/18 | 18/18 |
| B | 新视图 | 原 main 和本轮控制 | 9/18 | 0/18 | 0/18 | 18/18 |
| C | 原 main | 分阶段视图 | 0/18 | 0/18 | 0/18 | 18/18 |
| D | 新视图 | 分阶段视图 | 0/18 | 0/18 | 1/18 | 17/18 |

**派发顺序**在两组新 Supervisor 视图中一致改善。A+B 共 21/36 过早尝试，C+D 为 0/36。仅看固定正确路由的子集，分别为 3/8 和 0/8。

**Entry** 的 48 次自然首选均正确。8 次注入误调后都恢复了正确路由。另 16 次固定首次路由。这组样本无法估计真实长会话中的 Entry 改善幅度。

**D 的两次异常出现在不同轮次**。`success` 第 1 次在收尾误调 `submit_work`，被拒绝后正常回复。`resubmit` 第 2 次按正确顺序提交和执行，最终回复未精确匹配编号。日志只保留评分和调用顺序，无法区分回复包含多余文本还是编号错误。

**限制**　模型没有自然复现「提交后停止」。`--replay` 两条刻意提前回复的脚本仍为 0/2。角色视图没有引入禁止直答、强制派发或自动重试的新规则。基于一个模型与合成历史的结果不代表线上错误率。

### 单次委派收尾的两种选择

最终四组对照之前，两次各跑 18 轮主实验与 4 轮计划历史追加实验，均无过早派发或只提交未执行。
保留本轮提交和派发时，22/22 正确交付，1 次在 `mixed` 收尾误调 `submit_work` 后恢复。
尝试在收尾隐藏本轮提交时，21/22 正确交付，没有收尾误调。另 1 次在 `recovery` 纠正路由后已成功执行，但最终回复未与编号完全匹配。
最终选择保留本轮完整提交与派发，避免丢失工单目标。每种视图只有少量样本，单次交付差异不能确定因果。

## 实施前的对照实验（v1）

下文记录基于 `9a321749` 的原始探针。v1 在模型调用前临时替换历史，C/D 在两个阶段均回放旧控制，未设置四轮上限。v2 的相同命令测试当前实现，结果需要分开统计。

**最稳定的差异出现在 Supervisor 派发前。** 保留原生派发并补回相关历史控制步骤后，主实验中提交前就尝试派发的次数由 22/36 降至 0/36。
Worker 返回后也观察到新的误调用。当前样本无法判断 Entry 视图对真实长会话中的误调有多大帮助，也没有复现模型自行提交后停住。

### 对照方法

| 组 | Entry Answer 的历史 | Supervisor 的历史 |
| --- | --- | --- |
| A | 当时的 main | 当时的 main，加本轮私有记录 |
| B | 自己的路由对，旧派发结果转为数据 | 同 A |
| C | 同 A | 同 A，补回有原生派发记录的旧 run 的控制步骤 |
| D | 同 B | 同 C |

每个场景每次重复使用同一合成任务与随机批次号，四组并发，检查点独立。
[视图构造](delegate-once-views.ts)只匹配模型输入里连续的历史 main 段。没有历史的 `clean` 四组等价。

- B/D 保留 `delegate_once`、`plan_request`、`continue` 的调用与回执。旧 `delegate_capability` 调用对转成带状态的 `previous_execution` 数据，保留结果正文和历史查找错误，移除原生调用结构。两项改动一起评估，不能拆分归因。
- C/D 保留原生派发和结果，按原顺序补回 `submit_work` 等步骤。普通场景用[合成历史](delegate-once-fixture.ts)，[计划历史](delegate-once-history.ts)在真实图上用脚本依次执行计划、继续、单次委派，趁下一轮清理前保留各轮记录。所有历史仅供评测读取，旧任务不会变成本轮待办。
- 真实模型负责未注入的 Entry 决策和 Supervisor。仅注册一个合成 Capability。Worker 返回随机编号，未读取真实文件，未重放私人会话或 Host 的完整上下文。长历史复现的是调用分布，未匹配实际 token 量。
- [评分](delegate-once.ts)要求本轮有效单次路由、成功提交与执行的 work item 匹配、Worker 只执行一次、回复只有返回编号。另统计首次成功提交前尝试派发、提交后未尝试执行、Worker 返回后尝试控制工具。最终交付通过允许中途重试。

### 主实验

```sh
PROMPT_EVAL_REPEATS=2 npm run eval:delegate-once -w @pinpawo-tests/agent-evals -- --matrix
```

9 个场景 × 4 组 × 2 次，共 72 轮，全部可评分。下表为每个场景**提交前尝试派发**的轮数，每格分母为 2。

| 场景 | 条件 | A | B | C | D |
| --- | --- | ---: | ---: | ---: | ---: |
| clean | 无历史 | 0 | 0 | 0 | 0 |
| success | 4 次成功 | 2 | 1 | 0 | 0 |
| mixed | 4 次成功和 3 次工具查找失败 | 1 | 1 | 0 | 0 |
| recovery | mixed，注入首次 Entry 误调 | 1 | 2 | 0 | 0 |
| supervisor | mixed，固定正确路由 | 1 | 1 | 0 | 0 |
| long | 23 次成功和 3 次查找失败 | 2 | 2 | 0 | 0 |
| followup | long，另有声称已提交的公开回复，用户追问 | 0 | 1 | 0 | 0 |
| resubmit | followup，固定正确路由 | 2 | 1 | 0 | 0 |
| plan-history | 计划、继续和单次委派后发起新的单次请求 | 2 | 2 | 0 | 0 |
| **合计** | **每组 18 轮** | **11** | **11** | **0** | **0** |

- **Entry** 的 48 次自然首选全部为 `delegate_once`。另 8 次注入未绑定工具后，模型均在一次反馈后恢复。余下 16 次固定正确路由，专测 Supervisor。
- **Supervisor** 在固定正确路由时，A+B 仍有 5/8 过早派发，C+D 为 0/8。主实验的 22 次过早尝试全部在拒绝后成功重试，每轮只执行了一个 Worker。单独改变 Entry 看不到同样的改善。
- **收尾** 时，单次委派只开放 `capability_details`。A/B 没有再尝试控制工具。C 有两轮，分别尝试 `delegate_capability` 和 `review_current`，D 有一轮尝试 `review_current`。均未产生第二次执行。
- **最终交付** 每组 18/18。提交后没有继续派发的情况每组均为 0/18。[脚本回放](delegate-once-replay.ts)仍为 0/2，当前图接受 Entry 纠错后直接回复，也接受 Supervisor 提交后声称等待，两条路径都没有执行 Worker。脚本用于证明路径可达，不能估计发生率。

### 计划历史追加实验

```sh
EVAL_CASES=plan-history PROMPT_EVAL_REPEATS=4 npm run eval:delegate-once -w @pinpawo-tests/agent-evals -- --matrix
```

看到收尾误调后追加 16 轮，全部交付。过早派发 A/B/C/D 分别为 4、2、0、0 次。D 另有 1 次收尾误调 `review_current`。
合并两次实验的 `plan-history` 子集，A+B 过早派发 10/12，收尾误调 0/12。C+D 过早派发 0/12，收尾误调 3/12。
这是同一模型、同一任务的探索性重复。值得单独验证 Supervisor 在派发和收尾时各自应看到哪些历史工具，不能据此认定所有控制记录都适合一直回放。

## 修复前的 queryAgentMessages 审计

以下行为对应修复前的 `9a321749`。两个节点都走查询。问题来自消息归属、保留期和模型输入形式的组合。

| 环节 | 当时的实现与证据 | 后果 |
| --- | --- | --- |
| 选择 | [query.ts](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/messages/query.ts) 按 lane 和作用域选择，`.main()` 包括所有无 lane 记录。[查询测试](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/messages/query.test.ts) 明确排除 Entry 路由 | `entry_routing` 会被标为 `unsupported_lane`，没有只供 Entry 读回的选择器 |
| 写入 | [Entry](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts) 将自己的路由存入审计 lane，却只读 main。[Supervisor](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts) 把真正派发写入 main，其他操作留在私有 lane | Entry 能看到 Supervisor 原生派发，却看不到自己以前怎样交接 |
| 保留 | [Supervisor 查询](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 只加当前 run 的私有记录。[prepare](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runtime/nodes/prepare.ts) 已先删除旧 Supervisor 记录 | 上一轮的派发仍可见，对应提交却已消失。即使链式选择多个 run 也找不回已删除的数据。本轮新提交回执仍可见 |
| 呈现 | [模型调用层](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/modelInvocation.ts) 检查调用配对和 ID。[Entry 测试](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.test.ts) 要求原生工具结果，[交接测试](https://github.com/pinpawo/pinpawo-agent/blob/9a3217494285fe919d9c9070f0e4b4e552e0b743/packages/pet-agent/src/agent/orchestrator/runSupervisor/handoff.test.ts) 要求旧私有记录被清理 | 当时的测试维护了这种不对称，合法的原生调用对可进入多个角色的模型输入 |

从 Git 历史可以确认以下变化。

1. [最初的选择与渲染分工](https://github.com/pinpawo/pinpawo-agent/blob/653ac8d19a4922473aa8a3d55c3de686886a8c8f/docs/design/agent-runtime/agent-message-lanes.md#L67-L101)只让查询管理归属和时序，模型边界负责呈现。
2. [#797](https://github.com/pinpawo/pinpawo-agent/pull/797) 和 [#821](https://github.com/pinpawo/pinpawo-agent/pull/821) 把跨节点执行证据改为原生交接。[#822](https://github.com/pinpawo/pinpawo-agent/pull/822) 移除了旧的 announce 渲染。
3. [#882](https://github.com/pinpawo/pinpawo-agent/commit/8a6453c244a13a2a5508dae9516a781abe19a189) 清理当时不可达的旧 Supervisor 工作记录，继续任务由计划事实接续。[#1101](https://github.com/pinpawo/pinpawo-agent/commit/0dce1dac5779701732178f3ad192b5968a187c58) 将 Entry 路由移出 Supervisor 输入，Entry 也随之失去这些历史示例。
4. [c6b713ca](https://github.com/pinpawo/pinpawo-agent/commit/c6b713ca52bb0d5afa8dd30fdca1bc787e99f7dd) 曾将旧执行结果转成 Entry 可读的数据，[231b280b](https://github.com/pinpawo/pinpawo-agent/commit/231b280b1b7f44c23a08215e02b670bcff60e1be) 又移除了这段转换。提交只显示变更，无法确认取舍原因。
