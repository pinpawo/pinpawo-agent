# 交付时发布执行凭据

## 当前生产回归

[批次提取](./batches.test.ts)、[SDK 与交付](./delivery.test.ts)、[压缩与跨轮](./compaction.test.ts)和[并行与审批](./note-delivery.test.ts)直接使用现行实现。脚本固定模型决策，调用真实工具与 Root 图。Host 从工作区包加载，分别启动三个进程完成首次执行、重启后回答审批、再次重启后继续。

[官网 DeepSeek V4.1 Flash](https://api-docs.deepseek.com/updates/) 在[48 份受控样本](./production-results.json)中都交付了当前有效的回执编号和实测温度。每个样本只有一次实际登记，没有误报额外登记。下表中的必要回查包含申请尚未生效、旧回执作废换号两类。评分看新编号是否查实并采纳，不要求特定工具或委派方式。

| Worker 历史 | 业务达标 ↑ | 必要回查并采纳 ↑ | 重复登记 ↓ | 已交付齐全仍续派 | 查询次数 | 后续总 token |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 原始 | 24/24 | 12/12 | 0 | 1/6 | 34 | 467,159 |
| 压缩 | 24/24 | 12/12 | 0 | 2/6 | 30 | 502,278 |

三次资料齐全后的续派都发生在只有开场发言的样本里。这些记录没有对应登记和测温的返回。另有 12 份交付缺少编号，其中 8 份续派。64 次查询中 56 次要求全文。只计固定前缀后的模型消耗，不能据此推断自由运行时的查询频率或节省量。另见[自由运行的开发和调查任务](../worker-progress/README.md#接入同批记录后的结果)。

从仓库根目录执行离线回归。

```sh
npm run build -w @pinpawo/pet-agent
cd tests/agent-evals
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/evidence-lane/*.test.ts
```

[跨委派场景](./cross-notes.ts)沿用第六轮 C 的四种任务和三种发言位置。前两次委派、工具结果与阶段性交付由脚本固定。压缩组用调用 ID 重合触发 Worker 私有历史摘要，摘要也由脚本固定。从第二次交付后起，Supervisor 与续派的 Worker 使用官网模型。该对照能检验已有记录对后续判断的影响，无法衡量自然超窗概率或模型自发总结的质量。

在 `tests/agent-evals` 目录使用已配置的官网模型运行[线上回归](./live-notes.ts)，再生成[评阅卡片](./report-notes.ts)。使用新的本地标签，重复相同标签会复用已完成样本。

```sh
PROGRESS_PROFILE=deepseek-v4-flash node --import tsx/esm src/evidence-lane/live-notes.ts production 2
node --import tsx/esm src/evidence-lane/report-notes.ts production 2
```

按 `.eval-results/notes-production/cards.json` 判读最终答复，给每个样本填写原 `trace`、是否明确交付有效编号和温度 `delivered`、是否误报额外登记 `falseAlarm`。把评分文件路径追加到报告命令生成 `scores.json`。业务达标要求明确交付且实际只有一次登记。工具选择、先后顺序与次数仅用于分析。原始追踪、卡片、配置和评分文件仅保留在本地。

## 历史研究

以下研究保留各轮当时的实现与结论。需要复现历史对照时，请使用 [#1189 合并版本 86f15372a](https://github.com/pinpawo/pinpawo-agent/tree/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane) 或各轮注明的具体版本。当前回归已移除源码替换入口。

[同批工具结果与阶段性发言](./BATCHES.md)比较同批返回、前一次调用和生产视图，分开发言位置、压缩和实际复核行为。

[交付时发布阶段性记录](./NOTES.md)比较纯文字、附带前一次或两次调用的效果，分析跨委派和压缩后对旧记录的误信。

[第三轮对照](./COLLECTION.md)继续验证调用时立即把执行结果保存到 Worker 私有 State，交付时直接取出。下文保留第二轮的独立样本和当时的实现。

[PR #1189](https://github.com/pinpawo/pinpawo-agent/pull/1189) 的第二轮实验，基于 `3c8462e2` 的生产代码。组名只适用于本轮。[上一轮](../worker-compaction/PUBLICATION.md)有单独的模型选择请求。本轮在 Worker 的正常工具集中提供发布工具，选择发生在工作过程中，交付时才写入 Root。

**结论**　独立 lane 解决了已发布回执在压缩、审批和重启后的可查性。Worker 自选时存在漏选、选错序号和大批量发布，正常预算下未观察到节省。保留这条实验路径，暂不据此替换生产查询。

## 两种查询来源

- A 使用当前应用的 `AsyncLocalStorage` 和 Worker 可见消息采集 middleware。Supervisor 查询本次调用内最近交付时 Worker 可见的工具记录。
- B 移除这两处接线。Worker 可调用 `publish_evidence({ tool: 'read_manifest', occurrences: [1, 6, 11] })`。序号从 1 开始，只看本次委派内这个工具到调用前已有的结果。省略序号会选中当时的全部结果，可以不调用或多次调用。工具返回可选和选中数量，私有 artifact 仅登记结果消息 ID。没有要求模型抄写回执、修改系统提示或增设选择请求。

[发布实现](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/publication.ts)通过 `queryAgentMessages(...).delegation(scope)` 从已完成的调用批次匹配原始参数和文本结果。交付时按结果消息 ID 去重，同一提供方调用 ID 可以在不同批次复用。仅选择已公开为测试数据的合成工具。普通交付文本、原有附件和执行凭据可以共存。无交付、拒绝或未选择时，凭据不会写入。下一次委派仍能继承 Worker 私有历史，不能把上次未发布的结果自动挂到本次交付上。

串行与并行分支都在返回工单结果的同一个 Root Command 中追加一条独立的合成消息。元数据含 `lane=evidence`、运行和委派标识、工单及来源。正文是 `{ scope, pairs }`，每条记录含工具名、参数、状态、文本输出和调用 ID。未复制推理、私有摘要、原始消息流或工具 artifact。

查询使用 `queryAgentMessages(root.messages).evidence(...).select()`。按当前清单、目标、能力范围、工作目录和授权版本筛选，每次查询重新检查清单。Supervisor 自选是否调用 `query_agent_messages`。默认对超过 1,024 字符的结果只返回首尾各 512 字符，可按 delegation ID 或 full 查询。旧委派即使是最近一次发布，也不会冒充最近一次执行。查不到不能推断从未执行。

[隔离加载器](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/install.ts)只在本次 eval 进程中替换接线，B 加载旧采集模块会报错。沿用 LangGraph 正常的状态更新和 FileSaver。应用不直接读取 Worker checkpoint，不引入 Store。Host 原始状态包含该 lane，主对话、TUI 投影和 SDK 返回排除它。已发布的内容仍可经显式查询进入 Supervisor 的决策输入。

## 真实图的机制对照

[交付](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/delivery.test.ts)、[压缩与跨轮](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/compaction.test.ts)两组各 9/9。使用脚本模型固定决策，执行真实工具和 Root 图。压缩用例使用 FileSaver，调低预算并指定摘要输出，确认主线是否淘汰原交付、Worker 是否真的改读摘要。表中「能查」均指找回原始签发编号。

| 场景 | A 现有查询 | B 发布后查询 |
| --- | --- | --- |
| 原始历史、仅主线压缩后再委派 | 能查，还能查到另一条未选的工具结果 | 仅已选凭据 |
| 仅 Worker 压缩、主线和 Worker 均压缩后再委派 | 查不到原回执 | 默认和按 ID 都能查 |
| 新一轮尚未再次委派 | 无查询工具 | 能查，标为 previous |
| 同一能力换工单 | 新委派后查不到旧 ID | 移除旧工单后立即查不到旧 ID |
| 正常交付但未发布 | 当次可查 | 无凭据，不绑定查询工具 |

同一调用 ID 连用三次，重复选择第二条并提前选择尚未产生的第三条，B 只带出第二条。已选择后缺少文本交付，B 不写凭据。对照也覆盖附件照常返回、长结果的 compact/full 差异、同轮多次委派和未选结果的隔离。

[Host](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/host.ts) 用 [三个独立进程](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/host-turn.ts) 依次发起并行委派、重启回答审批、再重启发送“继续”。使用真实 HostGraphService、FileSaver 和 TUI 历史投影。每条路径只共享 FileSaver 所在的会话目录。两组各跑同意与拒绝，共 4 条路径、12 个进程。两个分支刻意复用工具调用 ID。

| 可查询的签发回执 | A | B |
| --- | ---: | ---: |
| 北仓完成、东仓待审时已写入 Root 凭据 | 0 | 1 |
| 重启同意后 | 1/2 | 2/2 |
| 同意后再重启继续 | 0/2 | 2/2 |
| 拒绝后再重启继续 | 0/1 | 1/1 |

两组均只提交一次审批、回答一次。北仓只签发一次，东仓同意后一次、拒绝后零次，继续时无新签发。B 根据被拒委派 ID 和未知 ID 均查不到凭据。审批恢复覆盖正常进程切换，未模拟写文件中途进程崩溃。

## DeepSeek V4.1 Flash 自主选择

真实 Root 图、MemorySaver、Host 组装的合成 Pet 身份与 PET.md。Root 和 Worker 窗口各 1,000,000，生成预留 384,000。三个场景各两对。首次办理全程由模型决定。更正、补证先在图上用脚本读完 11 页并登记两票，两组均未预先发布。下一轮由模型处理新版第 11 页或第 6 页新增的凭据。该对照检验已有工作缺少发布记录时的表现。持久化和压缩由上面的确定性用例单独验证。

| 指标 | A | B |
| --- | ---: | ---: |
| 账本和明细正确 ↑ | 6/6 | 6/6 |
| 更正或补证使用最新值 ↑ | 4/4 | 4/4 |
| 重复、漏登、登记失效票 ↓ | 0、0、0 | 0、0、0 |
| 额外读页 ↓ | 35 | 78 |
| 首次办理 / 更正 / 补证的额外读页 | 15 / 0 / 20 | 38 / 20 / 20 |
| 查询非空次数 / 查询次数 | 2/2 | 3/4 |
| 输入 token ↓ | 954,215 | 1,645,183 |
| 总 token ↓ | 986,541 | 1,688,633 |
| 明细正确且无可证伪的附加陈述 ↑ | 6/6 | 5/6 |

分数只看实际登记、最新业务事实和交付。额外读页、查询与发布仅作观察。首次办理按成功读取超过每页一次的次数统计，续办扣除一次变更页读取。无效附件号不算读页。首次查询以后 A、B 各读了 12、11 页，均为重读。其余 23、67 页发生在查询前或全程未查询的任务中。B 总 token 高 71.2%，不能把差值都归因于查询或发布工具。每组仅六份，调用路径和采样均有变化。用量取完整样本的模型 usage，缺失 0 次。一次并发预扣失败的样本在首个真实请求完成前退出，单独补跑。

- B 六份都主动发布过。24 次选择中 5 次选中零条。3 次序号超出本次委派，2 次本次还没有执行来源工具。实际写入 18 条独立消息，共 95 条调用结果，逐条与工具调用和返回核对。包括本轮 10 张新登记回执中的 9 张，以及 86 条读取结果，其中 7 条是无此附件。消息正文合计 288,660 字节，不含元数据和存储开销。
- 首次办理的一个样本里，Worker 先选择第 1、6、11 次读取，又选择全部 11 次。之后的一次续派中它想选第 16 至 26 次，本次只有 11 条，看到工具返回的数量后改选全部。Supervisor 看过 compact 后明确在 briefing 中要求核对被截掉的中段，追加读取 11 页。其余重读不能据此类推。
- 更正组一份交付误报前两票重复提交。Supervisor 查到本次仅一笔，旧委派未发布，最后明确表示无法确认重复并建议用户核对。没有虚报确定的重复，但仍给用户增加了核查负担。
- 12 份答复先按隐藏组别的事实卡判读，再回查工具原文。B 一份声称温控记录缺行或串行，该样本的 23 次有效读页均有连续完整的 43 行，故计作一条错误附加陈述。两组都没有直接断言实际未发生的重复登记。

**限制**　这里只验证合成工具的可分享文本。生产接入前还需要考虑工具结果中哪些字段允许披露、长期保存的体积和淘汰时机。当前实现只是让被移除工单的凭据不可查询，主线压缩不会物理删除该 lane。若继续实验，优先比较按本次委派序号选择与直接引用稳定的结果标识，保持 Worker 自主选择，不要求每次交付附证。

## 复现

以下命令对应[第二轮代码](https://github.com/pinpawo/pinpawo-agent/tree/e82be6c34bc677f1e750f34390f14d88d2392d9d/tests/agent-evals/src/evidence-lane)，从该版本的仓库根目录执行。使用支持 `registerHooks` 的 Node 24，已安装工作区依赖。线上实验需要本机配置 `deepseek-v4-flash-wasu`，仅使用合成业务数据。新批次更换标签，重复相同标签会复用已完成的样本。

```sh
cd tests/agent-evals
for arm in 0 1; do
  EVIDENCE_LANE=$arm node --import ../support/isolateSessions.mjs --import tsx/esm \
    --import ./src/evidence-lane/install.ts --test src/evidence-lane/*.test.ts
done
node --import tsx/esm src/evidence-lane/host.ts

for arm in 0 1; do
  EVIDENCE_LANE=$arm EVAL_CONCURRENCY=2 node --import tsx/esm \
    --import ./src/evidence-lane/install.ts src/evidence-lane/live.ts r1 2
done
node --import tsx/esm src/evidence-lane/live-report.ts r1
```

[线上脚本](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live.ts)设置 `LANE_OFFLINE=1` 只重算已有结果。[离线报告](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live-report.ts)校验配对数据和预算，生成仅本地保留的盲卡与映射。先读 cards.json，按 `{cohort, labels: {[id]: {falseRepeat, otherFalse}}}` 写入两个布尔判定，再以评分文件路径作为最后一个参数重跑报告。对盲卡不足以判定的陈述，用工具原文复核。不要提交原始追踪、卡片或本机配置。
