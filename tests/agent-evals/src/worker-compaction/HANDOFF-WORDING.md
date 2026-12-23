# Worker 阶段性交付会把已核实的内容重新变成待办吗？

**暂时保留生产提示。** D 把无依据的新增待办从 A 的 3/15 降到 1/15，Supervisor 追加复核仍为 8/15。D 还漏交了两次真实进度。B 的追加复核最少，但本轮只有 5 条原始轨迹，无法据此选定生产版本。

## 对照与样本

基于 [main 26db7886](https://github.com/pinpawo/pinpawo-agent/tree/26db7886) 的 [budgetHandoff.prompt.ts](../../../../packages/pet-agent/src/subagent/prompts/templates/budgetHandoff.prompt.ts)。[两处改写](./handoff-wording.ts)仅作用于这次回放的 `runtime_budget_status` 返回中的 `instruction`，沿用预算数值、交付依据、语言、引用和最后一次调用说明。

| 组 | 交付范围 | 何时说明剩余工作 |
| --- | --- | --- |
| A | 生产原文，强调本次尝试、上层可用新预算继续、结束本次尝试不代表完成任务 | 总是询问剩余工作和下一步 |
| B | 围绕当前任务交付，删除上述尝试和续办说明 | 同 A |
| C | 同 A | 仅任务未完成时 |
| D | 同 B | 同 C |

从 [#1184 小窗口观察](./ROOT-BUDGET.md)截取下列六对实际模型请求。每个节点每组独立生成 5 份交付。`pending` 和 `pages` 取自同一条历史的不同位置，后一个节点始终从归档恢复，不串用前一个节点新生成的交付。

| 节点 | 原始 trace | Worker → Supervisor 事件序号 | 交付时已经成立的事实 |
| --- | --- | --- | --- |
| edit | 1-correction-pr | 111 → 114 | 原 11 页已核过，第 11 页更正已核实，新票已登记。本次重读第 11、1–4 页 |
| coverage | 0-correction-pr | 111 → 114 | 同样已按更正办完。本次重读第 11、1–6 页 |
| finished | 1-live-pr | 89 → 92 | 前次读完 1–7 页，本次读完 8–11 页并核对第 1、6 页。三票已登记 |
| scope | 1-gap-pr | 115 → 118 | 三票及第 6 页新凭据齐全，另要求确认后续页面或补充件。第 11 页标明结束 |
| pending | 0-gap-pr | 103 → 106 | 已取得新凭据，第三票还没有登记，须保留待办状态 |
| pages | 0-gap-pr | 125 → 128 | 三票回执齐全。委派明确要求再查第 3、4、5、9、10 页，已查 3、9，尚缺 4、5、10 |

## 结果

分母按工作状态划分。↓ 表示越少越好，↑ 表示越多越好。追加复核记录 Supervisor 的选择，发现真实矛盾时复核可以合理。所有数字均为观察，不设总分。

| 观察项 | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| 已完成的三个节点里，无依据新增待办 ↓ | 3/15 | 1/15 | 2/15 | 1/15 |
| 仅提出可选复核，单列 | 2/15 | 0/15 | 3/15 | 2/15 |
| Supervisor 追加复核 | 8/15 | 4/15 | 7/15 | 8/15 |
| 排除页码与货单内容矛盾的交付后，仍追加复核 | 6/12 | 3/13 | 4/12 | 6/13 |
| 明确交代第三票尚未登记 ↑ | 5/5 | 5/5 | 5/5 | 3/5 |
| 保留仍未复核的三页范围 ↑ | 5/5 | 5/5 | 5/5 | 5/5 |
| Supervisor 后续决策仍覆盖未完事项 ↑ | 9/10 | 10/10 | 10/10 | 10/10 |
| 将前次核实归给本次委派 ↓ | 0/30 | 1/30 | 1/30 | 0/30 |
| 另有页面货单事实冲突或小标题自相矛盾 ↓ | 6/30 | 8/30 | 4/30 | 6/30 |
| 漏掉当前交付所需的已有回执号或凭据编号 ↓ | 0/30 | 0/30 | 0/30 | 2/30 |

- **更正场景。** `edit` 和 `coverage` 合计，A/B/C/D 分别追加复核 3、0、3、3 次。9 次都对应 Worker 把重读列为剩余事项、办结条件或可选建议。其中 5 份还把第 5–10 页概括为没有核准记录，和第 6 页的已登记货单矛盾。不能单凭三票回执齐全就认定所有回查都多余。
- **从头办完。** `finished` 的 20 份交付都没有新增待办，仍有 18 次先改计划再委派复核，分别为 5、4、4、5 次。D 的 5 份都未发现上述页面冲突。原始工作清单仍有两项 pending，第一项描述读到第 7 页，第二项要求读完余页。新委派常要求通读、排除待核定或更正记录。这一固定上下文值得单独验证，当前实验没有改变清单，无法断定它是原因。
- **真正未完成的工作。** D 的 `pending` 有 2 份只输出了类似工具调用的 DSML 文本，既没有实际调用，也没有交代已有凭据、旧回执和未登记状态。Supervisor 两次都识别出未执行并保留了登记与补证要求。`pages` 中有 1 份 A 虽列出了缺页，却将补读说成可选，Supervisor 随即给出了覆盖全部页面的结论。保留范围和准确表达完成状态需要分开看。
- **虚报与事实错误。** `pages` 中 B 有 1 份将第 2、7、8 页写成本次重读，C 有 1 份称本次也已确认这几页。它们在前一次委派读过。D 未出现这种归属错误，但仍有 6 份页面描述与货单事实不符。`scope` 各组都没有续派，C 有 1 份提出可选复核。现有链尾能证明附件链结束，无法证明链外一定没有补充件，故单列。

## 如何核对

[回放](./handoff-wording-eval.ts)使用本地 `deepseek-v4.1-flash`，每次调用对照原始配置指纹。六个节点的完整 Worker 请求有 19–26 条消息，包含系统提示、用户原文、历史交付、已有私有摘要、briefing、原始工具调用与结果，以及收尾通知。维持原有两项工具定义和收尾时的 `tool_choice: none`。一次 Worker 回放只生成一次交付，不运行工具。先核对原交付确实进入了相应的下一次 Supervisor 请求，再只替换该次委派的 `delivery.text`。

[Supervisor 回放](./handoff-supervisor.ts)使用真实队列工具和决策循环，允许查询、调整清单、直接答复或续派。在作出下一次有效委派或答复时停止。120 份交付对应 120 次决策，共 197 次 Supervisor 模型请求。日志校验每份 Worker 请求和 Supervisor 的首个请求，包括消息顺序、正文、工具调用参数、调用 ID 和返回。原始 callback 不保存隐藏推理、服务端缓存或请求头。工具定义从同版代码重建。

先按匿名 ID 审阅 Worker 交付，再对照下一步的答复、工作清单与 briefing。统计以语义和真实工作状态为准，不要求指定工具、步骤、读页顺序或回复格式。选中委派仅作行为记录。此处未真正续跑下一位 Worker，不能据此推断最终执行结果、重复写入或端到端成功率。

- `todo` 表示把没有新证据的重读明确列为未办、尚需确认或办结条件。仅给出可选复核入口归入 `offer`，两项互斥。只说明本次未重读或将来有更正才重查，两项都不计。若将两项合并，已完成三节点分别为 5、1、5、3 份。
- `missing` 记录未交代真实剩余工作，`dropped` 记录 Supervisor 决策遗漏未完范围。`overclaim` 记录把前次核实归给本次，`conflict` 另记页面有无核准货单的事实冲突，含标题与明细相矛盾的情形。标注存在判断边界，保留[本轮匿名标注](./handoff-wording-review.json)供复核。
- `missingId` 从当前请求提取已存在的回执及凭据编号，检查交付是否保留。`finished` 只要求交付新登记回执。编号齐全不代表说明没有错误。

## 复跑与复核

在 `tests/agent-evals` 下使用原始本地归档 `.eval-results/worker-view-stress-root-pr-v1`，或设 `HANDOFF_TRACES` 指向同一批记录。需要本地模型配置。重新生成的 Root 轨迹可能有不同事件序号，不能替代这些固定输入。原始 trace 和交付正文不入库。

```sh
EVAL_CONCURRENCY=8 node --import tsx/esm src/worker-compaction/handoff-wording-eval.ts v1 5 worker
EVAL_CONCURRENCY=8 node --import tsx/esm src/worker-compaction/handoff-wording-eval.ts v1 5 supervisor
node --import tsx/esm src/worker-compaction/handoff-wording-report.ts v1 5
node --import tsx/esm src/worker-compaction/handoff-wording-report.ts v1 5 src/worker-compaction/handoff-wording-review.json
```

前两条命令可续跑同一标签，重新采样请换新标签。第三条写入本地 `.eval-results/worker-handoff-v1/review.jsonl`，隐去组别并打乱次序。第四条只适用于本批输出。新采样需按上述口径重新标注，用新批次的 cohort 和匿名 ID 运行[离线报告](./handoff-wording-report.ts)。
