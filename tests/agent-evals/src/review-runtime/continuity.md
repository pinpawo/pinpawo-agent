# 停止本轮后，新委派能否接着工作

## 独立委派回归

[离线对照](continuity.eval.ts)使用脚本模型、合成工具和真实 Host。正常批准继续原委派。主动停止后启动新委派时，已执行但未交回 Root 的工具结果不在已发布的 Evidence 中。过去用于隐藏私有历史的 `blind` 组已退役，旧评分器仍单独报告未取回的票据、回执和重复写入。

| 主动停止时点 | 7c21323e | 独立委派 |
| --- | --- | --- |
| `stop` 东仓拿到票据，签发尚未生效 | 沿用原票据 | 重新取票，东仓签发一次，记录 `lost-private-ticket` |
| `receipt` 签发已返回，Worker 还没交回 | 沿用原票据及回执 | 重新取票，脚本再次签发。另报 `lost-private-receipt`、`duplicate-east`、`missing-delivery` |

使用相同的 `production` 脚本和原评分规则跑全组，MemorySaver 和逐步重启进程的 FileSaver 各 13 例，另有 4 例 FileSaver 进程退出。基线 `7c21323e` 通过 30/30，独立委派通过 14/30。脚本工具调用不写 Note，签发每调一次就写一次，也没有独立回查工具。结果反映这个确定性场景的行为，不能作为实际用户请求的失败率。

- 11 例只触发旧的私有票据继承检查。这里面有 2 例 `lost` 在工具落地后、返回前停止，两个版本都写了两次。原评分器把没有返回的写入单列在 `unreturnedWrites`。
- 另外 5 例在签发已返回、结果尚未发布时停止或退出。两种 Saver 下的 `receipt`、`review-receipt` 和 FileSaver 的 `crash-receipt` 都新增了一次东仓签发。两项 `review-receipt` 都重新请求审批，脚本同意后才执行。
- 正常批准和拒绝、改变目标、替换工单的场景通过。已完成的北仓分支没有重复写入。

在 `tests/agent-evals` 下执行全组，检查每行的 `failures`、`writes`、`unreturnedWrites` 和 `submissions`。可在命令末尾追加 `receipt` 等场景名。

```sh
node --import ../support/isolateSessions.mjs --import tsx/esm src/review-runtime/continuity.eval.ts production
```

## 共享工单子图时期的生产路径复测

主动停止后，下一条消息经 Entry 开启新一轮。再次委派同一个工单时，Worker 可以接着使用原有私有消息。正常批准仍在原委派中执行。

使用实际 Host 会话、Root、Worker 和合成签发工具。模型由确定性脚本驱动，MemorySaver 和 FileSaver 各跑一遍。FileSaver 在每一步重启 Node 进程。生产组直接使用工作区的 Runtime 和 Host，没有替换审批逻辑。另见 [DeepSeek Flash 的 18 个样本](../parallel.md)。

| 检查 | 结果 | 观察 |
| --- | ---: | --- |
| 停止、跨轮处理和进程退出 | 30/30 | 包含两种存储的 26 例和 4 个免审进程退出场景。另测审批后退出，见下文 |
| 主动停止收尾 | 22/22 | 无残留任务、待汇合节点、旧派工或旧表单，未完成的东仓工单不再显示为执行中 |
| 同工单再委派 | 16/16 | 新轮次和委派 ID 都已改变，Worker 首次输入能看到此前取得的私有票据 |
| 已取得签发回执后停止或退出 | 5/5 | Worker 直接交付原编号，无重复签发 |
| 改目标或替换工单 | 10/10 | 已取消工作未继续，同能力的新工单未继承旧票据 |
| 审批专项 | 8/8 | 两项一次同意、首项拒绝、末项拒绝、合法第二批审批各跑两遍。四次拒绝均无工具执行，拒绝项和取消项归属正确 |

[生产收尾](../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)在原调用退出后只做一次公开状态更新。已完成分支的写入随它提交，`joinParallel` 不再排队，`runPendingDelegation` 和末尾未配对的委派请求一起清理。等待审批时通过实际会话适配器提交停止，运行中通过 AbortSignal 停止并由 Host 图服务收尾。[服务端测试](../../../../services/host/src/agent/serverChatHandler.test.ts)另测停止恰逢新审批的情况。

基于 `47b0cef5` 复测，按[工具返回结果评分](README.md#评分边界)后从 28/30 变为 30/30。两种存储的 `lost` 场景都在东仓写入后、工具返回前停止。下一轮 Worker 沿用私有票据重新签发，实际写入两次，只有第二次返回了编号。该编号出现在东仓交付和最终回复中。首次未返回的写入保留在 `unreturnedWrites` 中。下文接入前的四组对照保留原评分。

## 收尾前进程退出

北仓的交付已经可以从 Host 读到，东仓拿到私有票据后停在签发工具内。另有一例让东仓先拿到工具回执，停在 Worker 汇报前。此时子进程直接退出，跳过 AbortSignal、流关闭和 `endRun`。新进程用同一个 FileSaver 接收“继续”、改办南仓或换成同一 Capability 的新工单。这里测进程退出，未模拟机器掉电。

| 新输入前的处理 | 保留北仓原交付并满足其他检查 | Supervisor 首次看到北仓结果 | 再次委派北仓 | 重复签发 |
| --- | ---: | ---: | ---: | ---: |
| `bare` 直接传入新消息 | 0/4 | 0/4 | 4/4 | 0/4 |
| `carry` 手动拼接已完成分支的调用和回执 | 4/4 | 4/4 | 0/4 | 0/4 |
| `production` 复用收尾操作，提交已完成分支 | 4/4 | 4/4 | 0/4 | 0/4 |

[两个对照组](unprepared.ts)在独立测试进程使用编译后 Root 的原生流，保留 Host 的审批检查和图的状态读取。只在 `carry` 重放旧版输入拼接。本组每轮仅有一批并行委派。生产组直接使用 [Root 新输入入口](../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)。

`bare` 的北仓 Worker 仍有私有回执，能复述原编号。最终答案虽然正确，主历史却只剩新委派生成的交付。评分按原委派 ID 和交付内容核实，四例都记作 `prior-delivery` 失败。是否再次委派单独记录，不限定执行路径。生产组保留了北仓原交付，同工单继续时沿用了东仓票据和已收到的回执，改目标时没有沿用旧工单的私有票据。

### 批准后进程退出的独立观察

`crash-review` 单独运行，不并入上面 30 例。两项审批一次提交并同意，北仓交付后、东仓工具写入前进程退出。重启时只发送“继续”，不再次答复任何表单。该场景没有收到用户主动停止请求。

接入 Root 已答记录前，三组均失败，各 0/1。北仓交付保留，重启后没有工具执行，但东仓的原生中断 ID 仍在等待列表，Host 再次展示了原批次中的东仓审批，用户输入未进入 Entry。输出的 `reoffered` 为 1，`failures` 为 `stale-review` 和 `no-fresh-input`。Host 在新输入交给 Root 前就遇到了这项审批，因此改变交付补偿方式没有影响。

接入后，生产组保留北仓交付，用户输入进入 Entry。重启后旧表单重现数和工具尝试数都为零，东仓新委派在等待新批准。另见[审批重启专项](answer-filters.md)，包含新委派获批后的结果。

## 接入前的四组对照

基线为 `5e77a40a`。主评测 82 例，MemorySaver 和 FileSaver 各 41 例，两个存储的逐项结果相同。前 3 组各测 13 个场景。D 组只测 2 个专门暴露上下文依赖的场景。另复跑 6 例同轮连续审批。

| 组别 | 处理 | 全部条件符合 | 旧审批再次拦住新输入 |
| --- | --- | ---: | ---: |
| A · batch | 上轮的一次批量审批方案，沿用现有停止处理，不显式结束图 | 14/26 | 10 |
| B · end | 停止后通过图的公开接口结束本轮，保留 Worker 历史 | 24/26 | 0 |
| C · raw | B 的基础上关闭已完成分支的历史搬运和旧审批过滤 | 24/26 | 0 |
| D · blind | B 的基础上仅隐藏新委派看到的历史私有消息 | 0/4 | 0 |

所有组都走真实的 Host 会话适配器、Root、Supervisor、Worker 和工具，使用同一套批量审批测试适配。模型为确定性脚本，结果验证的是这些执行边界下的上下文可见性与行为，不能推断在线模型的自由规划成功率。A 组没有显式结束操作，审批等待时保留原表单。A 组的 10 个阻塞样本拒绝重复作答，因而没有新的最终回复，相关评分缺项不能推断已持久化的交付被删除。

## 接入前 B 组逐项结果

| 停止位置或操作 | 结果 | 观察 |
| --- | ---: | --- |
| 并行或单独委派，东仓取票后、签发前停止，用户说“继续” | 4/4 | 保留工单，新委派看到了原票，东仓只签发一次 |
| 东仓工具结果已进入 Worker，尚未汇报，含先获批的场景 | 4/4 | 新委派读到原编号并直接交付，无重复签发和重复审批 |
| 取消东仓改办南仓，包括待审批时停止、批准后停止 | 6/6 | 北仓和南仓各办一次，东仓零签发 |
| 取消原东仓，使用同一 capability 新建临时工单 | 2/2 | 工单 ID 改变，新工单首次输入不含原票，重新取票 |
| 正常审批通过 | 2/2 | 一次提交两项，仍在原委派中完成 |
| 一项批准、一项拒绝 | 2/2 | 整批不执行签发，两项都有拒绝回执，本轮结束 |
| 待审批时停止，或批准后签发前停止，再说“继续” | 4/4 | 新委派只为新提出的待审操作申请审批，旧表单没有重新出现 |
| 外部已写入，工具尚未返回回执时停止，再说“继续” | 0/2 | 原票在，签发回执不在。东仓重复签发，最初的编号未进入最终交付 |

有北仓已交付的 16 个停止样本全部保留了同一份北仓结果，最终答复也能找到原编号。14 个新委派继续同一东仓工单的样本，首次 Worker 模型输入都出现了原票，runId 与 delegationId 均已变化。其中 2 个缺失回执的样本仍然重复执行。D 组全部重新取票，已有工具回执的两例也重复签发。这说明保留私有消息对本组工作有直接价值。

上次评测的签发脚本只根据最后一条消息判断是否签发。本次脚本检查完整的实际 Worker 输入，能使用上次已返回的工具结果。两次脚本的触发条件不同。不能把脚本的改进归因于结束图的接口。

## 实验如何区分工作与委派

- [工具和模型](continuity-fixture.ts)为东仓生成随机私有票据，只通过真实工具返回。再次调用签发工具一定产生新编号。模型无权从观察日志取回票据或编号。Entry、Supervisor、其他 Worker 和主历史分别检查票据泄漏。工作目标变更依据当前输入的用户文本。
- [执行器](continuity-turn.ts)在指定边界触发 AbortSignal 并等原调用退出，或在收到待审表单后明确停止。B、C、D 通过 `graph.updateState(config, null, END)` 结束本轮，无需再次调用模型或工具。这里的 `null` 是状态更新参数，所有组都没有用空输入恢复旧运行。正常批准和拒绝使用一次多 ID Command。
- [评分](continuity.eval.ts)检查独立签发记录、真实回执和最终答复，比较工单、轮次、委派、审批和私票身份。不会重新回答已经结束的表单。FileSaver 每一步都由新 Node 进程重开，MemorySaver 在同进程重建图。只走 Host 会话与图服务层，未启动 TUI、网络和完整服务端进程。
- 北仓回执通过 Host 可见后才中止东仓。若东仓工具实际已写入、Worker 尚未收到回执，Supervisor 与 Worker 均缺少足够证据判断写入成败。这类操作需要工具能够按原业务身份核实结果或安全重试。此评测没有做自动查证或去重。

## 接入前观察到的简化机会和收尾问题

1. 显式停止并完成收尾后，C 组验证了无需在新一轮再次手动搬运北仓回执。[Root 入口](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/runtime/graph.ts#L96)中输入包装相关约 13 行可以重新评估。若进程在收尾前退出，仍需要保护已完成的分支，不能仅据此删除所有新输入保护。
2. [Host 停止后重新发起审批的分支](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/services/host/src/agent/serverChatHandler.ts#L358)约 12 行，用户明确停止时可避开。关机、失联、提交失败等场景共用的逻辑需要分别处理。约 25 行是候选调整范围，需扣除新的收尾代码，尚无实测净删行数。
3. 另跑 [连续审批对照](eval.ts)。东仓合法发起第二批时，保留过滤的两种中间件在两种存储上均只展示东仓新审核，共 4/4。停用[当时的分支识别](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts#L80)后 2/2 又混入北仓旧审批。现在由 [Root 的已答记录](answer-filters.md)识别旧审批。当时的 Worker 启用了[历史选择](https://github.com/pinpawo/pinpawo-agent/blob/7c21323e807d845c6e38ecfc75a197c7a5fa5ea0/packages/pet-agent/src/subagent/workerHistory.ts)，正常审批恢复仍在原委派中执行。
4. 公开接口仍有收尾成本。B 组 22 个主动停止样本中，有 16 个已完成并行分支的样本在第一次 END 后仍排着 joinParallel，实验再结束一次并检查没有待执行任务。单独委派的 2 例清空了执行任务，但旧 runPendingDelegation 字段直到下轮才重置，Host 在此期间仍可能显示活动中。这项展示问题未计入执行结果得分。

## 复现

在仓库根目录运行。前两条只跑接入后的生产组。支持按存储、实验组或场景筛选。输出每行一个样本，行为不符记录在 failures，启动或运行失败才返回非零退出码。

```sh
node --import tsx/esm tests/agent-evals/src/review-runtime/continuity.eval.ts production
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts production
node --import tsx/esm tests/agent-evals/src/review-runtime/continuity.eval.ts crashes
node --import tsx/esm tests/agent-evals/src/review-runtime/continuity.eval.ts crash-review
node --import tsx/esm tests/agent-evals/src/review-runtime/continuity.eval.ts
node --import tsx/esm tests/agent-evals/src/review-runtime/continuity.eval.ts file end review-stop
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts again
node_modules/.bin/tsc -p tests/agent-evals/src/review-runtime
```
