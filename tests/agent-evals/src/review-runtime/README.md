# 并行审批、中断与重启对照

[审批过滤对照与生产复测](answer-filters.md)核对原生中断地址复用、重连快照和异常退出后的真实交付。当前 `answers.eval.ts` 还校验授权失败连续重问时，每次新问题都生成独立的公开表单 ID，重启后仍能回答当前问题。另见[接入前的 Root 写入方式对照](answers.md)。

[生产复测与停止后的工作连续性](continuity.md)记录了最终接入结果。运行 `eval.ts production` 验证正式审批路径。以下报告保留接入前的技术选型实验。表中的 `stock` 对应当时版本。在新版本运行它会观测到合并后的表单。

当前运行器在同一个等待点收齐全部选择后提交一次，逐项生效。拒绝首项和拒绝末项的场景都要求另一项执行一次，已返回的编号进入交付和最终回复。等待时选择 Stop run 会直接结束本轮，未提交的决定不会执行。下方历史观测保留当时的审批语义和评分口径。

## 怎么跑

在仓库根目录运行，使用 Node 24。无需模型密钥。最后两条命令分别只跑一个场景和一个实验组。

```sh
node --import tsx/esm --test tests/agent-evals/src/review-runtime/*.test.ts
node --import tsx/esm tests/agent-evals/src/review-runtime/answers.eval.ts
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts
node_modules/.bin/tsc -p tests/agent-evals/src/review-runtime
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts file approved-stop
node --import tsx/esm tests/agent-evals/src/review-runtime/eval.ts native
```

[运行器](eval.ts)每个样本输出一条 JSON。每次弹窗的条目数记录在 `forms`，每次提交给图的原生中断数记录在 `commands`。例如 `2+1` 表示先出现两项的一批，之后又出现一项。是否重复以审批身份判断。`failures` 列出未满足的行为，实验程序出错才返回非零退出码。

## 评分边界

工具负责外部写入的幂等性。测试工具分别记录调用、写入和返回编号三个时点。[评分](permit-results.ts)保留全部尝试和写入（`attempts`、`writes`），用 `unreturnedWrites` 标出写入后未能返回编号的仓。此时重试可以返回原编号，也可以产生新编号。仅发生写入不能算任务已完成。

框架需要保留工具已返回的结果。`missing` 和 `missingFromReply` 分别统计对应仓的交付和最终回复中缺少的已返回编号。已取得结果后重复执行、旧审批重现、未经批准执行仍会扣分。接入前的历史数据保留当时的评分口径。

## 实验边界

- 基线为 `5e77a40a`，Node 24.16.0，langchain 1.5.14，@langchain/langgraph 1.5.1。使用实际 Root 图、Worker、工具、[HostGraphService](../../../../services/host/src/agent/agentGraphService.ts) 和 [runAgentSessionTurn](../../../../services/host/src/agent/chatSessionAdapter.ts)。模型由[确定性脚本](fixture.ts)驱动，固定并发和打断时机，不测试模型的规划概率、网络协议、TUI 或服务端连接管理。
- 两个 Worker 各自签发随机编号，复用同一模型调用 ID。测试工具把每次尝试与实际签发分开追加到独立的临时文件，不去重。Supervisor 只看真实消息中的交付。读写账本只供工具和评分使用。
- MemorySaver 同进程重建图与 Host 服务。[FileSaver](../../../../services/host/src/fileSaver.ts) 每一步重启 Node 进程并校验 PID，重新构建模型、工具、图和 Host，使用前一进程收到的表单作答。进程退出实验在北仓交付已从 Host 可见、东仓仍被阻塞时直接退出，不触发 Abort 或正常收尾。这里测的是进程丢失，不模拟断电。
- [子进程](child.ts)仅在测试进程内切换模块解析，全部使用工作区源码。没有修改生产文件或直接读写 checkpoint。[批量适配](batch.ts)只覆盖固定的授权模式、批准和拒绝。对同一暂停点构造一个表单，核对身份和完整性后按中断 ID 一次性回送各项选择。不会重复回答旧表单。
- [恢复探针](bridge.ts)让 Host 原有流在指定实验中接收 `null`。如果重开时仍看到已答审批，会先给真实 Host 会话发送“继续”记录它是否再次出示旧表单，再独立测试原图能否在没有新答案时继续。这不代表生产 Host 已支持自动续跑。立即停止用 AbortSignal，协作暂停用全新的 RunControl，并在请求暂停后放行已开始的工具。
- `stock` 只记录当前 Host 首张表单，不拆成多次提交。`batch` 保留当前审批中间件。`native` 改用[原生 HITL](native.ts)和相应的输入输出格式。`raw` 跳过新输入准备。`sync` 在 batch 基础上把图的 durability 改成 sync。历史组没有生产组的 Root 已答记录。原先的回执过滤已从生产和实验中移除，重跑历史组可能观察到不同的待答表单。

## 接入前的观测

共 47 例，其中 MemorySaver 19 例、FileSaver 28 例。19 例符合全部观察条件，28 例至少一项不符，其中包括故意移除保护逻辑的对照和只看首张表单的现状基线。另加 12 次进程退出复跑，逐项结果与主实验一致。各组场景覆盖不同，合计比例不能用来比较实现优劣。

| 组别 | 全部符合 | 未满足的条件 |
| --- | ---: | --- |
| stock | 0/2 | 首张表单只展示一个 Worker |
| batch | 15/24 | 已答审批重现、进程退出后等待、协作暂停后换轮或写入后退出时重复执行 |
| native | 4/14 | 拒绝后再次调用模型、已答审批重现、进程退出后等待 |
| raw | 0/4 | 第二批出现旧审批，或已交付的北仓重复执行 |
| sync | 0/3 | 已答审批重现，或东仓写入后进程退出导致重复执行 |

一次性批准和拒绝后零执行分别为 4/4 和 8/8。已批准后立即停止或协作暂停的 8 例，全部在重开时再次展示东仓审批，均只提交过一次决定。随后用无新输入的探针恢复，8/8 都保留了已完成的北仓编号并补齐了东仓回执。立即停止有一次未写入的东仓尝试，协作暂停则让东仓在暂停前完成写入。

| 场景 | 结果 |
| --- | --- |
| 同时等待审批 | 接入前 Host 首次只显示一项。batch 和 native 一次显示两项、一次提交，全部通过后各签发一次。 |
| 首项拒绝，或先同意、再拒绝 | 两种存储、两种审批实现、两种拒绝位置共 8 例，全部零次工具执行。现有实现直接结束。原生实现每个 Worker 又调用模型一次。 |
| 东仓合法发起第二次审批 | 两组先显示两项，第二批只显示东仓新操作。关闭分支匹配后，北仓旧审批混入第二批，评测停止作答。 |
| 免审，立即停止后恢复同一运行 | 东仓开始两次，只签发一次，北仓没有重做。 |
| 免审，协作暂停后恢复同一运行 | 东仓在暂停前写入，恢复后补齐交付，无重复写入。 |
| 免审，停止后以新用户消息“继续” | 保留已有处理，北仓只签发一次。去掉分支匹配，北仓再次签发。 |
| 免审，协作暂停后以新用户消息“继续” | 东仓工具已写入，父图还没有对应交付，脚本按缺失交付再次委派，东仓签发两次。 |
| 已批准后立即停止或协作暂停 | 两种存储和两种中间件都重新展示东仓旧审批。恢复原运行无需再提交，最后各签发一次。 |
| 免审，东仓写入前退出进程 | FileSaver 重启后原运行只补东仓，交付完整。 |

[单 Worker 对照](hitl.test.ts)另测一条模型回复中多个工具。原生 HITL 被拒后若模型再次提议同一操作，会再触发审批。若同批含一个免审工具，原生返回中两条调用只有一条回执，Worker 的历史视图排除了这组不完整配对，下次模型输入看不到拒绝回执。

## FileSaver 进程退出复测

北仓已交付，东仓停在写入前或已写入还未返回的瞬间。每个单元跑三次，含主实验一次和补测两次。下面是重新加载会话后，再用原运行无输入恢复探针的结果，未再次批准。三组在恢复前都重新展示过东仓旧审批。

| 退出时机 | batch 默认落盘 | native 默认落盘 | batch 同步落盘 |
| --- | --- | --- | --- |
| 批准后、东仓写入前 | 3/3 仍等待审批 | 3/3 仍等待审批 | 3/3 恢复，最终各签发一次 |
| 东仓已写入、回执未返回 | 3/3 仍等待，缺东仓回执 | 3/3 仍等待，缺东仓回执 | 3/3 重复签发东仓，第一份东仓编号缺失 |

另测免审工具，东仓已写入但尚未返回时退出。默认和同步落盘各跑一次，恢复时均重复签发东仓。既有北仓交付始终能找回。同步落盘也无法让外部写入与图状态同时提交。工具若有真实副作用，需要能凭原操作身份查证结果或安全重试。本实验没有给工具加去重保护。

## 接入前的代码拆分评估

- 批量恢复可以直接用 LangGraph 的多 ID Command。基线[读取首项](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/interrupt/readPendingInterrupt.ts#L45)与[构造单 ID 命令](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/services/host/src/agent/agentGraphService.ts#L116)两处连同解码入口共约 33 行要调整，仍需处理表单聚合、身份校验与退回规则。不能视为净删 33 行。
- 原生 HITL 承担了基本收集和挂起，但 [ReviewInterrupt](../../../../packages/pet-agent/src/agent/orchestrator/interrupt/reviewInterrupt.ts#L224) 约 151 行中还包括拒绝收尾、用户反馈、取消、授权和非法回答处理。[工具审批中间件](../../../../packages/pet-agent/src/agent/orchestrator/toolkitReviewMiddleware.ts#L688)的自动审批和会话授权没有等价验证。
- [当时的图恢复适配](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/runtime/graph.ts#L96)和[分支匹配](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts#L80)约 38 行。关闭后分别复现了旧审批和重复签发。RunControl 也无法替代主动立即停止。
- 行数按本次基线的物理行估计，包含注释。试验没有证明可以等价删除任意一个完整模块。可独立考虑内联[当时的中断状态读取](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/interrupt/settleAbortedRun.ts)，以及复用两个审批文件中约 37 行相同的消息构造逻辑。
