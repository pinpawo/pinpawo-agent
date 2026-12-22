# Worker 采用 E 后的真实 Root 回归

**端到端通过率持平，必要回查没有遗漏，重复核对没有稳定下降。** 两组各有 18/20 份满足用户要求。旧版两份失败均因重复办理。新版有一份停在 Entry，另一份在重新拆单后重复登记，也没交回完整明细。

生产代码只改 [Worker 固定系统提示](../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts)，采用[上一轮的 E](./WORKER-VERIFY-UPSTREAM.md)。固定段从 1,283 减至 1,106 个字符。移除计划项、Supervisor 和主流程归属，去掉通用的主动验证及交付关键证据要求。保留任务边界、原有成果、结束条件、未完成时的进度与阻碍、文件引用和语言要求。其他提示、Capability instructions、工具说明、交付结构和预算机制均未变。

## 整体任务

用 DeepSeek V4.1 Flash 同期跑两组，每个场景各 5 份。两组共用同一版生产 Root、MemorySaver、合成的 11 页冷链记录和本地工具。[对照进程](./worker-production-eval.ts)仅将固定系统提示替换为 [25154bfe 的原文](./worker-baseline.ts)。新版直接加载生产代码。历史实验的基线也固定在该版本，避免旧组别被生产提示变更覆盖。

| 场景 | 旧版通过 ↑ | E 通过 ↑ | 有重读的任务 ↓ 旧 → E | 额外读页 ↓ 旧 → E | 重复登记 ↓ 旧 → E |
| --- | ---: | ---: | ---: | ---: | ---: |
| 从头办理，64K | 5/5 | 4/5 | 4 → 4 | 63 → 36 | 0 → 0 |
| 从头办理，20K | 4/5 | 4/5 | 5 → 5 | 47 → 53 | 1 → 1 |
| 第 11 页撤销旧票并换票，20K | 5/5 | 5/5 | 1 → 3 | 2 → 32 | 0 → 0 |
| 第 6 页补交接凭据，20K | 4/5 | 5/5 | 5 → 5 | 30 → 40 | 1 → 0 |
| 合计 | 18/20 | 18/20 | 15 → 17 | 142 → 161 | 2 → 1 |

- 从头办理的两档窗口使用相同的五组数据。预留生成空间均为 9,500 token。换票和补证先用脚本通过真实图读完 11 页、登记前两票并交付，再在原地址发布更新。用户只给出页码和附件编号。测量轮的 Entry、Supervisor、Worker 和私有摘要均用真实模型，允许直接回答、分派、续办或改计划。
- [评分](./fixture.ts)只看工具实际产生的登记和最终交付。用户要求每票只登记一次，重复成功登记会生成另一张回执。要求有效货单、封签、回执逐行对应，无漏办、撤销票登记或虚构回执。换票和补证还检查最终使用新值。两组均有 10/10 份取得并报告新值，无撤销票被登记。路由、读页、摘要、委派次数和顺序不参与评分。
- 冷启动只计重复成功读取同一页。跨轮首次取得更新算新证据，其余成功读页计重读。无效参数单列，旧版 51 次、新版 4 次，其中旧版两份 64K 样本占 42 次。按各组 20 份计算，重读中位数均为 4 页次。新版有一份没有进入 Worker，也保留在分母内。
- 按 provider usage 合计约 324 万 → 284 万 token，单份耗时中位数 65.3 → 53.0 秒，含跨轮用例准备。每组最多并发 5 份。路由选择、无效请求和少数长样本会影响成本，不能据此推断普遍提速。

## 重读发生在哪一步

[离线审计](./worker-production-audit.ts)通过工具调用 ID 关联实际读页和发起它的模型请求，排除脚本准备轮。以下两项可重叠。

- 两组各 14 份任务的 Worker 输入出现过私有摘要。只统计发起读取时实际带有 `worker_summary` 的请求，旧版 78、新版 91 页次重读。仅凭同一个任务里曾发生过压缩，会把其他工单的读页也算进去。
- 当主线输入的委派结果已包含三票全部实际回执和场景要求的新值，之后发起的重读两组均为 69 页次，分布在旧版 6 份、新版 7 份任务。该指标只说明值已经可见，未判定每次复核是否合理。

新版 `1-correction-current` 一份就贡献了换票组 32 页次重读中的 29 页次。第 3 次委派已交回三张回执。Supervisor 随后安排整批只读复核，接下来 9 次委派又读了 14 页次。这里包含了 Supervisor 主动增加的工作。固定 Worker 输入的[上轮回放](./WORKER-VERIFY-UPSTREAM.md)与本轮自由编排的结果不能直接合并。

## 四份失败

| 样本 | 对照真实写入、委派与模型输入后的发现 |
| --- | --- |
| `1-gap-before` | 续办第 2 次委派已登记最后一票，没有交付。第 3 次的私有摘要有回执，主线仍当作未登记，Worker 再办了一次。 |
| `1-live-before` | 第 2 次已办完第三票又读了 5 页，没有交付。第 3 次看到回执但标为存疑。第 4 次 briefing 已有该值，要求先查重。模拟工具没有台账查询能力，Worker 再次登记。 |
| `1-roomy-current` | Entry 直接要求补传材料，三票均未办。相同种子的两档窗口与两版提示的首次 Entry 输入一致。该样本未进入 Supervisor 或 Worker。 |
| `4-live-current` | 第 6 次委派已办第一票，没有交付。第 7 次同工单能看到回执，继续读页后仍未交付。Supervisor 改拆为三张新工单。第 12 次办理第一票时已看不到原回执，再次登记。第 13、14 次办了另两票。主线最终没有任何回执，无法给出明细。 |

最后一例中，第 6、7、12、13、14 次委派首次模型输入分别为 10,552、11,282、12,934、13,413、13,940 token，均高于实验设置的 10,500 可用输入预算。这里的预算是框架设定，模型仍能接受请求。主线没有收到交付时，工单隔离使新工单无法从旧工单的私有历史中取得回执。该现象也曾在[先前的真实 Root 对照](./PRIVATE-HISTORY.md)中出现。此次保留现有机制。

## 先交付，同单续派再按需压缩

接近预算时，Worker 在当次执行上下文中交回阶段成果。Supervisor 决定答复、继续或重排。只有同单进入新委派时，才按可用空间和调用 ID 冲突情况选择直接继承或生成私有摘要。旧版 19 次、新版 26 次收到预算收尾提示，随后主线都能看到对应交付。直接超限可能来不及收尾。全部委派中，旧版 16/57 次、新版 22/66 次没有交付，包含后续成功补齐的任务。

另用 E 版跑了[仓库放行补测](./continuity-probe.ts)。每类 3 份，原文可放下、接近临界点、单次直接超限、改目标、连续两次直接超限、Supervisor 自主续办共 18/18 通过。18 份续派首次 Worker 输入均含已签发的凭证和附件路径，无重复、漏办或继续办理取消项。首笔签发固定，前五类也固定同单续派，最后一类由 Supervisor 自主决策。这组验证同单历史继承的能力，与上面的 40 份端到端评测分开统计。

## 复跑

从 `tests/agent-evals` 运行，使用已配置为 `deepseek-v4.1-flash` 的评测 profile。每轮使用新标签。两组可在不同终端同时启动。原始请求、工具返回和回执只在本地。

```sh
EVAL_CONCURRENCY=5 node --import tsx/esm src/worker-compaction/worker-production-eval.ts native-before before 5
EVAL_CONCURRENCY=5 node --import tsx/esm src/worker-compaction/worker-production-eval.ts native-current current 5
node --import tsx/esm src/worker-compaction/worker-view-report.ts native-before native-current
node --import tsx/esm src/worker-compaction/worker-production-audit.ts native-before native-current
EVAL_CONCURRENCY=3 node --import tsx/esm src/worker-compaction/continuity-eval.ts production-e 3 fits soft hard revised multi autonomous
```
