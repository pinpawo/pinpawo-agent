# Root 记录已答事实以后，Host 和交付回执各自还需要管什么

[Root](../../../../packages/pet-agent/src/agent/orchestrator/interrupt/readPendingInterrupt.ts)通过一条 `Command({ resume, update })` 逐条记录本轮已答问题。判断依据含本轮、任务、中断 ID 和问题内容，Worker 更新问题后可以使用同一 ID 重新提问。[Host](../../../../services/host/src/agent/serverChatHandler.ts)仅在当前答复交给图处理期间，暂时隐藏重连快照上的同一张表单。

## 生产复测

基于 `47b0cef5` 复测，按[工具返回结果评分](README.md#评分边界)后从 17/18 变为 **18/18**。以下检查有交集。

| 检查 | 结果 | 观察 |
| --- | ---: | --- |
| 同 ID 重问 | 4/4 | 单个 Worker、并行两项缩为一项、重问后重启、连续重问再退出。每次新提问都能收到答复 |
| 工具开始后异常退出，旧审批不再阻塞 | 8/8 | 重启后新输入均进入 Entry。新委派需要审批的 6 例全部重新询问，另外 2 例已有回执或用户更换目标 |
| Host 确认接收后立即重连 | 1/1 | 快照显示运行中。并发重复提交返回 `session_busy`，完成后旧提交返回 `review_closed` |
| Host 确认接收后，图收到答复前退出 | 1/1 | 重启后保留完整的两项待答，工具零执行，客户端需要重新提交 |
| 合法第二批、未答、无效选择、部分批准和整批退回 | 5/5 | 无效或不完整提交没有产生已答记录。任一拒绝后两项均未执行 |

新增 `crash-review-solo-effect` 让 Worker 因会话授权无法应用而连续两次重问。每次作答前重启，核对相同的中断 ID 和审批条目。第三次改选单次批准，进入签发工具后、写入前退出。重启后 Root 仍有一个原生中断和三条已答记录，Host 没有重新展示旧表单。用户输入“继续”后，新委派沿用原私有票据，重新获得批准后只签发一次。

`crash-review-lost` 在东仓写入后、工具返回前退出。重启后没有重现旧审批，新委派重新获批。东仓实际写入两次，第一次未返回，第二次返回的编号进入交付和最终回复。原评分把首次编号缺失和重试都计为失败。新评分保留两次写入的记录，核对已返回的编号。

另跑[同一轮第二批审批](eval.ts)的 `again` 对照。在 MemorySaver 和 FileSaver 上，生产路径都先展示两项，第二批只展示一项，最终写入三次。未记录 Root 已答事实的 `batch`、`native`、`raw` 测试路径均再次展示两项，六例都因旧审批混入第二批而停止作答。这些对照沿用各自的实验性批量审批实现。另见[停止与继续的回归结果](continuity.md)。

## 接入前的五组对照

以[上轮 C 组](answers.md)为共同基线。生产源码基线为 `73dc449e`，Node 24.16.0，LangGraph JS 1.5.1。当时只在 eval 子进程切换开关。

| 组别 | Host 的 acceptedReviews | 按交付回执过滤旧中断 | 同 ID 重问通过 | 工具已开始，重启后旧审批阻塞 | 确认收到答复后、图处理前的快照 | 总通过 |
| --- | --- | --- | ---: | ---: | --- | ---: |
| `append` | 保留 | 保留 | 0/3 | 0/7 | 运行中 | 13/17 |
| `no-host` | 关闭 | 保留 | 3/3 | 0/7 | 旧审批 | 15/17 |
| `no-receipt` | 保留 | 关闭 | 0/3 | 0/7 | 运行中 | 13/17 |
| `neither` | 关闭 | 关闭 | 3/3 | 0/7 | 旧审批 | 15/17 |
| `handoff` | 关闭，另做临时快照保护 | 关闭 | 3/3 | 0/7 | 运行中 | 16/17 |

前四组对照两处过滤各自的作用。补充组 `handoff` 只让重连快照暂时隐藏正在提交的同一张表单。出现新的 `interrupt.requested` 或这次处理结束时清除标记。它不参与审批准入、事件转发、执行结果判断或持久化。该组仍有一份短期的内存状态。

## 交付回执可以退出审批判断

实验中关闭回执过滤仅令[原 Root](https://github.com/pinpawo/pinpawo-agent/blob/73dc449e/packages/pet-agent/src/agent/orchestrator/runtime/graph.ts#L133) 的 `settledTaskIds` 返回空集合。保留交付消息、委派身份和新输入前提交已完成分支的操作。用 Root 的已答记录判断剩下的问题哪些需要人回答。

- 北仓已交付，东仓在工具内退出。关闭回执过滤后 Root 读回两个旧中断，开启时只有一个。两种情况下 Host 都没有展示旧表单。
- 东仓在同一并行步骤收到第二次批准后退出。五组都保留了三条已答记录。关闭回执过滤的组仍能在 Root 看到首批北仓中断。Host 没有把它混入东仓下一张表单，北仓的原委派和编号都保留一次。
- 每组七个工具启动后退出的样本中，五个样本新委派提出新的受审操作，均在再次获得批准后才执行。已有工具回执的样本复用原编号，变更目标的样本没有继续签发东仓。两类样本均未出现多余审批。
- **五组共同失败一例。** 东仓外部写入成功、工具回执尚未返回时退出。新委派再次获批后重复签发，首次编号缺失。审批历史不能证明外部写入结果。

## 同一个 ID 可以对应需要再次回答的问题

合成工具提供一个可提交的会话授权选项，但没有授权匹配器。Worker 应用授权失败后在同一节点重新提问。测试同时核对原生 ID、审批条目、Host 事件、会话快照和实际写入。

| 场景 | 保留 Host 缓存 | 关闭 Host 缓存，含补充组 |
| --- | --- | --- |
| 一次授权失败，重启后再答 | 当场报告失败，重启后可以作答 | 当场重问，重启后也可以作答 |
| 单 Worker，连续两次授权失败 | 首次重问被挡住，零次签发 | 两次重问都可见，改选单次批准后签发一次 |
| 并行两项，只有东仓连续授权失败 | 双项变成东仓单项时可见，第二次重问被挡住 | 依次显示 2、1、1 项，北仓和东仓各签发一次 |

[旧版 ServerChatHandler](https://github.com/pinpawo/pinpawo-agent/blob/73dc449e/services/host/src/agent/serverChatHandler.ts#L472) 用已提交的表单 ID 过滤事件并判断本次返回。聚合表单缩为单项时 ID 改变，相同单项再次提问时 ID 复用。保留缓存的两组在后一种情况下都报告失败。两次无效选项、部分批准、尚未作答、正常第二批和整批退回另有独立对照。

## 重连和进程退出是两个不同的时点

[同进程实验](answer-live.ts)利用真实 [ResidentPetCoordinator](../../../../services/host/src/host/residentPetCoordinator.ts#L161) 和 [会话快照](../../../../services/host/src/serverHandlers.ts#L237)，在确认接收后暂缓加载上下文，读取快照并发起第二次提交。这个暂停用于确定性复现，不能据此推算实际时间窗口或发生概率。

- 完全关闭 Host 过滤的两组在该窗口仍显示原表单。五组都拒绝了重复提交，返回 `session_busy`。工具运行时快照都已显示运行中。完成后再次提交返回 `review_closed`。各组只有一次成功接收，两个工具各写入一次。
- 在相同的确认时点直接结束进程，图尚未收到 Command。五组重启后都保留原来的两项待答，已答记录为零，工具零执行。评分要求待答表单完整保留。客户端可能需要重交，这不计入工具已开始的七例。

## 如何复测

接入前五组实验共 85 个组合，每组包含 14 个分阶段启动进程的场景和 3 个同进程场景。另复跑 15 个同进程组合，核对表单条数和 ID，未计入分母。

[当前运行器](answers.eval.ts)使用生产代码，已移除临时实验开关。两个无效输入场景直接在会话适配层验证，其余走[真实 Host 服务端](answer-host.ts)。Root、Worker 和临时 FileSaver 由真实运行时创建。使用进程内客户端、[脚本模型与合成签发工具](continuity-fixture.ts)，未测试真实网络、在线模型或机器断电。进程退出使用 `process.exit(23)`，跳过流和本轮收尾。每行 JSON 的 `failures` 列出未通过的检查，运行器或子进程错误才返回非零状态。

```sh
node --import tsx/esm tests/agent-evals/src/review-runtime/answers.eval.ts
node --import tsx/esm tests/agent-evals/src/review-runtime/answers.eval.ts live
node --import tsx/esm tests/agent-evals/src/review-runtime/answers.eval.ts crash-review-solo-effect
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts again
node_modules/.bin/tsc -p tests/agent-evals/src/review-runtime
```
