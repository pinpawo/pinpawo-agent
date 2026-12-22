# 同一工单跨委派继承私有历史

[#1183 第二阶段](https://github.com/pinpawo/pinpawo-agent/issues/1183)把私有压缩放到同一工单再次委派时。正常收尾仍使用完整工作上下文。Supervisor 决定后续编排，Worker 通过[私有视图](../../../../packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts)读取最近的有效摘要和后续工作记录。详见[运行设计](../../../../docs/design/agent-runtime/run-scoped-supervisor-session.md#阶段性交付与同单续办)。

## DeepSeek Flash 对照

使用 `deepseek-v4.1-flash`，A 为 main 的 `c127d2ff`，B 为 `a1d49200`。两边各跑 35 份，使用相同的场景种子和合成工具。两版都保留原有角色提示、工具、预算收尾与交付协议。直接加载各自的生产图，绕开历史实验的模块替换。

| 场景，每组 5 份 | A 通过 ↑ | B 通过 ↑ | 重复办理笔数 A → B ↓ | token 中位数 A → B ↓ | 耗时中位数 A → B，秒 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原始记录可直接继承 | 5 | 5 | 0 → 0 | 3,332 → 3,018 | 6.0 → 4.7 |
| 正常阶段交付，明细在私有记录 | 0 | 5 | 0 → 0 | 2,997 → 8,319 | 5.6 → 12.6 |
| 一次签发直接超限 | 0 | 5 | 5 → 0 | 2,447 → 10,072 | 3.8 → 11.4 |
| 超限后用户改目标 | 0 | 5 | 5 → 0 | 2,850 → 10,319 | 5.5 → 13.7 |
| 两次超限，第三次委派汇总 | 0 | 5 | 15 → 0 | 3,377 → 17,641 | 4.8 → 19.8 |
| 超限后 Supervisor 自主续办 | 0 | 5 | 5 → 0 | 11,779 → 32,124 | 12.8 → 35.5 |
| 11 页冷链，自主编排和执行 | 5 | 4 | 0 → 3 | 143,604 → 265,012 | 57.9 → 94.9 |

前六行的[仓库放行场景](./continuity-probe.ts)固定第一笔真实工具调用，回执编号和附件路径只出现在返回文本中间。Entry 按脚本路由。前五行固定同单续派，评 Worker 交付，第六行由真实 Supervisor 决定续办并评用户答复。第一笔之后的 Worker 和摘要均用真实模型。检查实际办理、撤销项、重复签发、编号及路径归属。没有把工具顺序、是否压缩或委派次数设为通过条件。

在这 30 份续办中，第一张回执及路径在后续 Worker 首次请求中的可见数从 5 提高到 30。原始记录放得下的 5 份，B 没有调用摘要模型。正常阶段交付组 A 已知道北仓办过，5 份都缺原始明细。超限组首份结果均为 `missing_deliverable`，原始工具回执在同一工单内仍可读取。用户改目标时两组均未办理已取消的南仓。

## 失败样本和成本

[冷链场景](./stage.ts)从第一份附件开始，由真实 Supervisor 和 Worker 决定如何办理。入口固定 `delegate_once`。使用[原有评分](./fixture.ts)核对办理结果和用户答复。两组均无漏办。B 的 `live-4` 有 3 笔重复登记。

1. 第 5 次委派成功登记 3 票，随后触及输入上限，主线没有收到交付。
2. 第 6 次委派仍是原工单，Worker 的实际输入包含全部 3 张原始回执。它继续读取附件，再次超限，仍未向主线交付。
3. Supervisor 把工作拆到 3 个新工单。新工单只能看主线和各自的私有上下文，3 票分别被再次登记。

这次故障说明同单证据可见和主线知道操作已完成是两个不同条件。这里保留工单隔离。没有把私有摘要自动当成交付，也没有强制续派或替工具去重。

冷链总委派从 18 增至 45，未交付从 2 增至 17，重复读页从 35 增至 64。B 的 13 次摘要共消耗 99,597 token，整体用量从 718,655 增至 1,472,325。新增开销还包括更多轮的主线编排和 Worker 请求。另有 19 次 Worker 请求的实际输入超过实验设定的 10,500 token 可用预算。新委派首次调用依赖字符粗估，真实用量在调用后才可用。该预算用于模拟压力，模型服务仍能接受这些请求。

合成场景刻意放大历史缺失。各组样本少，模型调用有随机性，耗时受并发和服务波动影响。较低用量也可能源于没有找回明细。不要从合计通过率推断其他任务的成本或可靠性。

## 复跑

在两个独立 checkout 安装依赖。在基线 checkout 的同一目录放入 B 版的 [continuity-eval.ts](./continuity-eval.ts) 和 [continuity-probe.ts](./continuity-probe.ts)。配置本地 DeepSeek Flash profile 后，在各自的 `tests/agent-evals` 下执行，标签每次使用新值。

```sh
export LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false EVAL_CONCURRENCY=6
node --import tsx/esm src/worker-compaction/continuity-eval.ts warehouse 5
node --import tsx/esm src/worker-compaction/continuity-eval.ts supervisor 5 autonomous
node --import tsx/esm src/worker-compaction/continuity-eval.ts cold 5 live
```

样本和本地回调 trace 写入忽略目录 `.eval-results/worker-continuity-<标签>/`。用量包含模型上报的输入、输出和摘要调用。回归测试另见[预算交接与审批](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/budgetHandoff.test.ts)和[异常摘要](../../../../packages/pet-agent/src/subagent/workerSummary.test.ts)。
