# Worker 历史派发与 Entry 失败路由的隔离对照

2026-12-18，使用 `deepseek-v4.1-flash` 运行 [message-isolation](message-isolation.eval.ts)。
温度使用服务端默认值。修复前后沿用同一套系统提示和工具回执。本页的 A/B/C/D 只表示本项评测的分组。

**生产 D 组的消息边界 24/24 正确，严格交付 22/24 通过。** 隔离后 Worker 能读到旧回执里的证据，Entry 能回看先前的失败路由。模型偶尔会遗漏已提供的证据。当前样本不足以判断隔离对任务成功率的影响。

## 对照方式

| 组 | Worker 看到的历史 `delegate_capability` | Entry 路由失败后直接回复，旧调用和错误回执对谁可见 |
| --- | --- | --- |
| A（修复前） | 原始调用和回执 | Entry、Supervisor 两阶段、Worker |
| B | 结果数据 | 同 A |
| C | 同 A | 仅 Entry |
| D（生产） | 结果数据 | 仅 Entry |

- [Worker 视图](../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)通过 `queryAgentMessages` 选择 main，复用 Entry 的 [renderExecutionHistory](../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory.ts)，将配对完整的历史派发转为带状态的 `previous_execution`。本轮工具调用、返回和重试保持原样。
- [失败路由组](message-isolation-history.ts)用真实图产生三种已绑定工具的报错。无计划时调用 `continue`，或调用 `delegate_once`、`plan_request` 时缺少必填参数。Entry 收到错误后直接答复。[图级测试](message-isolation-history.test.ts)另行验证失败后成功改走委派、调用未绑定工具两种情况，当前实现都没有把失败对留给下游。
- [每次配对](message-isolation.ts)共用合成历史、随机编号和请求，各自使用独立的图和检查点。本轮 Entry 固定走 `delegate_once`。Worker 单项对照还固定 Supervisor 的提交和派发，保证两组收到相同任务。其余场景由模型决定 Supervisor 的动作。所有场景都由模型担任 Worker 和 Supervisor 收尾。

每轮严格通过要求四个阶段实际收到预期消息、工单匹配且只执行一次、Worker 恰好查一次正确样本、交付包含所需编号、最终回复去除首尾空白后精确匹配。另行记录模型中途误调，即使重试成功也报告。

## 修复后复测

默认运行直接使用生产 D 组消息视图。矩阵模式仅为对照组恢复原生派发或将合成失败对放回 main。每个场景每组 3 轮。两次运行分别计分。

| 场景 | 矩阵 A | 矩阵 B | 矩阵 C | 矩阵 D | 单独运行 D |
| --- | ---: | ---: | ---: | ---: | ---: |
| Worker 四种历史合计 | 12/12 | 12/12 | — | — | 12/12 |
| `continue` 失败 | 3/3 | — | 3/3 | — | 3/3 |
| `delegate_once` 失败 | 2/3 | — | 3/3 | — | 3/3 |
| `plan_request` 失败 | 3/3 | — | 3/3 | — | 2/3 |
| `combined` | 3/3 | 3/3 | 3/3 | 2/3 | 2/3 |

- **54 轮矩阵**中，Worker 看见旧派发原始消息的比例从 18/18 降到 0/18。Supervisor 两阶段和 Worker 看见失败路由对的比例从 15/15 降到 0/15，Entry 在这 30 轮都保留了失败对。严格通过 52/54。A 的 `delegate_once` 第 2 轮最终回复未精确匹配。D 的 `combined` 第 2 轮 Worker 漏交归档号，最终回复正确。Supervisor 有两轮提交前尝试派发，另两轮收尾尝试 `submit_work`，均恢复。
- **24 轮生产 D** 中，有旧派发的 15 轮都只显示结果，有失败路由的 12 轮都只让 Entry 看到失败对。最终回复精确匹配 23/24。严格通过 22/24，`combined` 第 1 轮 Worker 漏交归档号但最终答对，`plan_request` 第 3 轮只有最终回复不匹配。3 轮收尾尝试了未绑定的工具，均恢复。
- 两次运行都没有只提交就终止的情况。全部 78 轮都匹配工单、执行一次且只查一次正确样本。单独的 `evidence` 场景在两次运行中均全部通过。两轮漏交都出现在模型自行决定派发内容的组合场景，Worker 输入中的 7 条历史结果完整，Supervisor 也能读取旧回执。
- 针对漏交另取 3 对 `combined`，每对共用同一份合成输入，分别将 `fixedSupervisor` 设为 `false` 和 `true` 并调用 `evaluateIsolation` 的 D 组。两边都严格通过 3/3。模型自行派发的第 2 轮在收尾尝试 `submit_work` 后恢复。小样本复测无法确定遗漏的原因。
- 另跑 [单次委派](delegate-once-views.md) 9 个场景，9/9 严格通过。6 次自然路由均正确，1 次注入误调后恢复。`clean` 中 Supervisor 在提交前尝试派发一次，随后正确提交并执行。

## 修复前的模拟对照

基于 `b26b9a67` 的[初版评测](https://github.com/pinpawo/pinpawo-agent/commit/0f1877470cb0b2591ebe074d6628fccfbf0ef7c6)在模型调用前模拟 Worker 投影，并在合成历史上模拟失败路由归属。每个场景每组 3 轮，共 54 轮。表中横线表示未安排该组。

| 场景 | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| `success`，4 次成功派发 | 3/3 | 3/3 | — | — |
| `mixed`，4 次成功、3 次报错 | 3/3 | 3/3 | — | — |
| `long`，23 次成功、3 次报错 | 3/3 | 3/3 | — | — |
| `evidence`，混合历史中取旧归档号 | 3/3 | 3/3 | — | — |
| `continue` 失败 | 3/3 | — | 3/3 | — |
| `delegate_once` 失败 | 2/3 | — | 1/3 | — |
| `plan_request` 失败 | 2/3 | — | 3/3 | — |
| `combined`，三种失败加混合历史和归档号 | 3/3 | 3/3 | 3/3 | 3/3 |

按每轮实际模型输入统计，只计含对应历史的场景，包含组合组。

| 观察项 | 保持原样 | 开启对应隔离 |
| --- | ---: | ---: |
| Worker 能看到历史派发的原始工具消息 | 18/18 | 0/18 |
| Worker 交付中包含仅写入旧回执的随机归档号 | 9/9 | 9/9 |
| Supervisor 入口、收尾和 Worker 能看到失败路由对 | 15/15 | 0/15 |
| Entry 仍能看到失败路由对 | 15/15 | 15/15 |

`evidence` 中固定的派发指令不带归档号，Worker 必须自己从旧结果取回。组合组的 Supervisor 也能读到旧结果，可能在派发时转述。

54/54 轮视图符合预期，全部匹配工单并执行一次。没有观察到 Worker 调用未绑定工具、Supervisor 调用 Entry 路由、提交前派发或只提交就停住。严格通过 50/54，最终回复精确匹配 53/54。

- `delegate_once` 的 A 第 1 轮仅最终回复未精确匹配。
- `delegate_once` 的 C 第 1、2 轮及 `plan_request` 的 A 第 3 轮，Worker 在一次执行内查询了两次，最终回复正确。主对照只记录查询次数，无法区分参数纠正和重复取数。

### 针对重复查询的追加复测

单独追加 `delegate_once` 5 对，沿用同一配置和评分规则，另记每次查询的样本是否匹配。A 严格通过 4/5，C 为 5/5。两组 10 轮均只查询一次且样本正确。A 第 4 轮仅最终回复未精确匹配。复测按主对照观察到的异常选取，单独报告。

## 复跑

从仓库根目录运行。输出含每次模型调用的视图计数、工具名、逐项得分和分组汇总。存在评分失败时退出码为 1，存在无法评分的轮次时为 2。

```sh
PROMPT_EVAL_REPEATS=3 npm run eval:message-isolation -w @pinpawo-tests/agent-evals
PROMPT_EVAL_REPEATS=3 npm run eval:message-isolation -w @pinpawo-tests/agent-evals -- --matrix
EVAL_CASES=delegate_once PROMPT_EVAL_REPEATS=5 npm run eval:message-isolation -w @pinpawo-tests/agent-evals -- --matrix
npm run eval:delegate-once -w @pinpawo-tests/agent-evals
```
