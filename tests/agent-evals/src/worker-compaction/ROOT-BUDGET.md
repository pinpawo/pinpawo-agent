# Host 正常预算主回归与小窗口观察

本次比较 [main 的 c127d2ff](https://github.com/pinpawo/pinpawo-agent/tree/c127d2ff) 和 [#1184 的 18aff8c6](https://github.com/pinpawo/pinpawo-agent/tree/18aff8c6)。使用同一份评测代码，分别加载两个版本的完整 pet-agent 源码。两个版本一起比较了私有历史、Worker 和 Supervisor 提示及工具说明，无法把变化单独归因于某句提示。

## 评分口径

只有正常预算进入主回归。冷启动、跨轮继续和直接答复都检查最终业务记录与用户收到的明细。每票应登记一次，已撤销货单不得登记，货单、封签、回执必须相符，不能在正确明细之外另列矛盾记录。更正和补证还需交付新值。

超限、中间未交付、续派次数、读页顺序、是否调用某工具、重读、耗时与 token 只供诊断。重复调用不扣分，本题实际新增重复登记才违反用户要求。工具幂等性不由框架评分。未进入 Worker 的任务仍按结果计入全组，进入 Worker 的配对分析只用于解释重读。

本次用原有 50 份正常预算和 20 份压力记录离线重算，未新增模型调用。[评分函数](./worker-production-score.ts)根据任务种子、实际登记和最终答复重建结果，忽略归档中的旧判定。压力样本不输出通过、失败或通过率，采集错误和预算混报仍会报错。

## 正常预算

DeepSeek V4.1 Flash 的本地配置按 [Host 的规则](../../../../services/host/src/agent/agentChannel.ts) 解析。Root 和 Worker 的窗口均为 1,000,000 token，生成预留 384,000。按 [Worker 预算规则](../../../../packages/pet-agent/src/subagent/budgetMiddleware.ts)，输入估算到 466,000 触发收尾，输入上限 616,000，两者相差 150,000。上限是调用前的预算判断，未限制服务端实际计量。

各组 5 个场景，每场景 5 份配对输入。↑ 越多越好，↓ 越少越好。重读统计成功返回的已读页次，包括主动复核，未逐次判断其必要性。

| 场景 | main 通过 ↑ | PR 通过 ↑ | main 重读 ↓ | PR 重读 ↓ |
| --- | ---: | ---: | ---: | ---: |
| 从首份附件开始办理 | 5/5 | 4/5 | 72 | 35 |
| 已办两票，用户只说“继续” | 5/5 | 5/5 | 31 | 10 |
| 更正末页，原待办货单失效 | 5/5 | 5/5 | 26 | 0 |
| 已登记货单新增凭证，另有一票待办 | 5/5 | 5/5 | 25 | 21 |
| 三票均已办完，只整理明细 | 5/5 | 5/5 | 0 | 0 |
| 合计 | 25/25 | 24/25 | 154 | 66 |

- 两边都实际调用 Worker 的 19 对，重读 **141 → 66 页次**，11 对减少、7 对相同、1 对增加。两版分别有 16 和 12 次无效附件查询，未计为成功读取。
- 两边更正和补证均 **10/10** 查到并交付新值。重复登记和误登记已撤销货单均为 0。测试轮实际成功登记 30 和 27 笔。两边各有 5 份整理明细直接回答且正确。
- 唯一失败是 PR 的 `3-live-pr`。Entry 要求补交附件，没有发起委派，三票均未办理。对应 main 与 PR 的首个模型请求中消息角色和正文相同。失败发生在 Supervisor 和 Worker 运行前，仍计入整体得分。
- 从头办理且成功的样本中，Supervisor 收到三份回执后，main 仍有 5/5 份追加委派，PR 为 3/4，后者的 briefing 都要求再核对。对应这部分重读为 58 和 29 页次。现有改动尚未消除主动复核。
- Worker 实测单次最大输入分别为 22,466 和 25,428 token。两边均无上下文收尾提示、无私有摘要、无未交付委派。原先关注的补证输入 `gap-0` 在 PR 上一次委派就交齐了，未重读旧页。正常组能检验常规任务表现，不能证明压缩可靠。
- 全组模型报告的总 token 为 2,434,770 和 1,871,869，配对进入 Worker 的 19 份为 2,206,980 和 1,859,811。全组单份耗时中位数为 19.1 和 15.0 秒，含本地准备和并发等待。样本小，模型输出有波动。

## 小窗口压力观察

只取相同任务的前两份种子，每版 10 份，独立分析。沿用旧评测的 Worker 20,000 窗口和 9,500 预留，收尾触发 7,500、输入上限 10,500，缓冲 3,000。固定历史的准备轮使用 64,000 窗口，Root 沿用旧评测默认值。相同 10 份输入在正常预算下两版均 10/10，无未交付委派、无重复登记，重读 61 和 31 页次。

| 观察项 | main | PR |
| --- | ---: | ---: |
| 报告更正或补证新值的份数 | 4 | 4 |
| 重读页次 | 84 | 67 |
| 重复登记笔数 | 1 | 0 |
| 未交付的委派 / 总委派 | 3/24 | 12/36 |
| 回执和新值交齐前未交付 / 该阶段委派 | 2/17 | 1/14 |
| 回执和新值交齐后未交付 / 该阶段委派 | 1/7 | 11/22 |
| 出现未交付委派的样本 | 3/10 | 5/10 |
| 私有摘要模型调用 | 0 | 19 |
| 模型报告总 token | 924,984 | 1,258,340 |
| 单份耗时中位数 | 34.4 秒 | 55.1 秒 |

按发起委派时 Supervisor 已见到的回执和所需新值划分。PR 交齐后的 11 次未交付中，10 次来自三份更正或补证样本。Worker 交付时把先前已核对、本轮未重读的页面列入剩余事项或建议复查。另一次发生在 Supervisor 自行追加的复核中。回放预算判断时，12 次里有 10 次工具返回后估算已超限，2 次加入收尾提示后超限。

`1-live-main` 的第二次委派已成功登记末票却没有交付，第四次再次登记。最终表格看起来完整，实际多了一笔。PR 的 `0-live-pr` 在第三次委派登记三票后没有交付。第四次同单续派能直接看到三条原始回执，补交明细且未重登。该次恢复靠的是原始记录，不能归功于摘要。PR 的压力组有 7 份 Worker 看到了私有摘要。总体看，极小窗口下仍会反复续派，不能把最终通过等同于中间过程稳定。

## 方法与复跑

从头办理使用真实 Entry、Supervisor、Worker。另四类先在真实 Root 和子图用脚本执行固定首轮，实际读取 11 页并写入两份或三份模拟登记，经 MemorySaver 延续到测量轮。测量轮全部由真实模型和原生图决定路由与工具调用。使用合成附件和本地登记工具，未访问真实业务系统。

首次读取新版页面计作新证据。离线审计按 callback 对照工具结果和实际读页记录，不把历史准备轮算成本轮工作。下列 main 和 pr 命令默认使用正常预算。追加 `stress` 才运行压力观察。

在两份源码树中使用本次相同的 `tests/agent-evals`，分别进入该目录运行。两版使用相同 Host 和依赖，main 可以只替换副本中的 `packages/pet-agent/src` 为 `c127d2ff` 的完整目录。参数 main 和 pr 只是结果标签，请核对实际源码版本。下列命令按所在版本各执行两条。

```sh
# main
EVAL_CONCURRENCY=5 node --import tsx/esm src/worker-compaction/worker-production-eval.ts root-main-v1 main 5 normal
EVAL_CONCURRENCY=3 node --import tsx/esm src/worker-compaction/worker-production-eval.ts root-main-v1 main 2 stress

# PR
EVAL_CONCURRENCY=5 node --import tsx/esm src/worker-compaction/worker-production-eval.ts root-pr-v1 pr 5 normal
EVAL_CONCURRENCY=3 node --import tsx/esm src/worker-compaction/worker-production-eval.ts root-pr-v1 pr 2 stress
```

把两份本地结果目录放在同一个 `.eval-results` 下或用本地软链接。每次重跑使用新标签。报告拒绝混用不同预算，配对审计检查场景输入与配置一致。请勿提交原始 trace。

```sh
for mode in normal stress; do
  node --import tsx/esm src/worker-compaction/worker-view-report.ts "${mode}-root-main-v1" "${mode}-root-pr-v1"
  node --import tsx/esm src/worker-compaction/worker-production-audit.ts "${mode}-root-main-v1" "${mode}-root-pr-v1"
done
```

## Review 记录

以下为当时实现上的独立离线故障注入，未计入上述真实模型统计。两项均留作后续观察，不阻塞本次合并。

1. [摘要接收](https://github.com/pinpawo/pinpawo-agent/blob/7c21323e807d845c6e38ecfc75a197c7a5fa5ea0/packages/pet-agent/src/subagent/workerSummary.ts#L99)会接受部分非空异常响应。[私有视图](https://github.com/pinpawo/pinpawo-agent/blob/7c21323e807d845c6e38ecfc75a197c7a5fa5ea0/packages/pet-agent/src/agent/orchestrator/messageViews/capability.ts#L43)从这条摘要开始，后续委派不再看到被覆盖的成功回执。使用 Host 的 DeepSeek 适配器和内存流，正常预算下首次登记，第二次构造工具调用 ID 冲突触发摘要，第三次消除冲突。明确返回 `length` 时第三次能重新看到原回执。只收到一段文字就结束且缺少完成标记时，第三次仍只看到半句话。Anthropic 适配器模拟的带文字 `stop_reason=refusal` 也被接纳。
2. **可单独跟进。** [私有历史选择](https://github.com/pinpawo/pinpawo-agent/blob/32c60d849b59f86a31f7d9a2eef882c4f639d604/packages/pet-agent/src/subagent/continuation.ts#L79)在刚保存摘要、Worker 首次回复前中断、再续派时主线增长的组合下，可能略去唯一一份放不下的摘要，也没有显示本可容纳的缺口提示。缩小输入后原摘要再次可见。没有删除原始记录。
