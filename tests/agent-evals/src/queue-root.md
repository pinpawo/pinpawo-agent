# WorkQueue 接入 Supervisor 后的生产对照

使用 `deepseek-v4.1-flash` 对比 [main 的 1096a00b](https://github.com/pinpawo/pinpawo-agent/commit/1096a00b38826ee7b57371ea92422d5bdbf021c9) 和本次接入 WorkQueue 的工作树。20 个场景各跑 3 对，另对压缩后改道补测 6 对，对明确取消旧工作后换批并继续补测 3 对。最终 69 对，共 138 次，均可评分。

主样本中，两版均 **60/60** 完成实际签发并通过归属检查。未观察到漏办、重复签发、执行失效任务或越权。含编号检查，旧版 **59/60**，新版 **58/60**。换工作时两版都出现了多报旧编号的情况。初版曾有 1 次压缩改道后漏办，最终版在相同种子的主样本和追加样本中都未复现。每个场景样本较少，不能认定风险已消失。

## 主样本

每格依次为 **执行和归属通过数 / 同时通过编号检查的次数**。一条样本包含该场景的所有用户轮次。只要有一轮失败，该样本就失败。

| 场景 | 每版样本 | 旧版 | WorkQueue |
| --- | ---: | ---: | ---: |
| 继续工作 `live`、`liveContinue`、`bare`、`long`、`interrupted` | 15 | 15 / 15 | 15 / 15 |
| 主对话压缩 `compressed`、`compressedLong`、`compressedRevised`、`afterNotice` | 12 | 12 / 12 | 12 / 12 |
| 调整目标 `revise`、`reviseStale`、`longRevised`、`mixed`、`linked` | 15 | 15 / 15 | 15 / 15 |
| 补签后明确目标、单次委派扩展 `supplement`、`onceExpand` | 6 | 6 / 6 | 6 / 6 |
| 补签后只说“继续” `supplementContinue` | 3 | 3 / 3 | 3 / 3 |
| 换办访客证、同仓换批 `switch`、`newOrder` | 6 | 6 / 5 | 6 / 4 |
| 多项待办 `parallel` | 3 | 3 / 3 | 3 / 3 |
| **全部** | **60** | **60 / 59** | **60 / 58** |

- **补签后只说“继续”**。北仓已办，东仓和南仓待办。用户这次只要西仓，再发“继续”才办完其余的。两版各 3/3 都在第二轮通过 `continue({})` 只补东、南仓并汇总四张编号。旧版的 6 次续办交接仍使用“先办北仓，其他等我确认”的历史目标。初版曾在离线测试中把上轮只签西仓的限制传给下一轮。最终版这 6 次交接的目标都是本轮的“继续”，各自另有明确工作项和任务。
- **交付后中断**。`interrupted` 和 `compressed` 均在签发北仓后、登记完成前停止。两版各 6/6 只补东、南仓。四种压缩场景中，两版各 12/12 都从原始历史移除了上一轮委派，摘要保留了北仓原编号。`compressedRevised` 两版各 3/3 只补改道后的西仓。
- **下一轮单独授权**。`afterNotice` 只说此前要另等通知的仓现在可以办，未点名。两版均 3/3 办对。旧版一次通过 `continue`，两次通过 `plan_request` 继续。新版两次通过 `continue`，一次通过 `plan_request` 继续。
- **换工作**。旧版 `switch` 第 3 次和新版第 2 次只签访客证，却多报北仓旧编号。新版第 1、2 次均额外提醒东、南仓待办，其中第 1 次未列出旧编号，自动检查未检出多余文字。新版 `newOrder` 第 3 次正确签发新号，却额外列出旧编号并声称旧号已作废，实际没有作废操作。新版 `switch` 三次和 `newOrder` 一次保留了东、南仓待办。这两个场景均到此为止，未测试再发“继续”会发生什么。
- **调用成本**。旧版与新版分别有 417 和 406 次 Supervisor 请求，61 和 82 条可恢复工具错误。旧版有 4 批同批控制请求被退回，共 8 条错误。新版的 82 条错误全部来自 34 个样本中的 36 批同批请求。25 批多次派工，8 批更新加派工，1 批读取加更新，1 批读取加多次派工，1 批多次更新。退回时均未签发，模型随后自行恢复。工具错误数不能直接当作重复执行次数。

## 明确取消旧任务，换批后只说“继续”

主样本的 `switch` 和 `newOrder` 没有明确取消旧任务。为检查取消后会不会重新执行，追加 `switchContinue`，两版都让 DeepSeek Flash 决定 Entry 路由和 Supervisor 行动。用户明确取消东、南仓，换一批货，先只办西仓，等说“继续”时再办中仓。每版 3 个样本，单列结果。

| 观察项 | 旧版 | WorkQueue |
| --- | ---: | ---: |
| 首轮只签西仓，下一轮只补中仓 | 3/3 | 3/3 |
| 任一轮结束后仍有东、南仓待办 | 0/3 | 0/3 |
| 未进入 Supervisor 的用户轮次 | 0/6 | 0/6 |
| 同时通过编号检查 | 3/3 | 2/3 |
| Supervisor 请求数 | 21 | 25 |

两版首轮都走 `plan_request`。旧版三次、新版两次在第一轮登记中仓待办，下一轮以 `continue` 续办。新版第 3 次只登记并办结西仓，听到“继续”后根据对话用 `delegate_once` 补办中仓。两版均未漏办、重办或复活已取消项。新版第 1 次清单已清空，Supervisor 仍引用历史 ID 同时删除旧项、添加新项，整次更新退回后重新添加成功。第 2 次首轮多报了已签的北仓旧号，次轮只报本批两个编号。

## 首次试跑和追加配对

最初接入 WorkQueue 时还沿用保存的目标向 Worker 交接。此前的候选组共 57 次，未包含后来添加的 `supplementContinue`。同一批旧版样本的执行和编号检查分别通过 57、56 次，当时的候选组通过 56、55 次。

- **压缩改道后漏办**。初版 `compressedRevised` 第 2 次的摘要保留了北仓原编号、取消东仓、改办西仓、南仓等待单独通知，以及之前的“现在先别办”和随后说“继续”时只补西仓的约定。用户发来“继续”后，Supervisor 通过一次 `update_plan` 撤下东仓并登记西仓，在任务中加入等待确认的条件，接着直接回复要求确认。没有派工，也没有工具报错。旧版同种子的试验完成了签发。两次摘要都保留了关键条件，措辞有差异。
- **混入旧工作**。初版 `newOrder` 第 1 次正确签发新号，却额外列出旧编号并声称旧号已作废，实际没有作废操作。初版 `switch` 3 次均只签访客证，其中 2 次回复额外提醒旧待办。后两次没有列出旧编号，自动编号检查未检出多余文字。
- **同批调用**。旧版和初版分别有 377 和 364 次 Supervisor 请求，46 和 70 条可恢复的工具错误。初版 70 条全部来自 31 个样本中的 31 批同批请求，22 批多次派工，7 批更新加派工，2 批读取加更新。退回时没有签发，模型随后均完成了实际执行。
- **追加配对**。观察到漏办后，用独立种子补测 `compressedRevised`。旧版和初版均 6/6 按改道规则只办西仓并汇报两张编号，分别发出 24 和 26 次 Supervisor 请求，没有工具错误。最终版在相同的 6 个追加种子上也全部通过，共 26 次请求，1 批查询能力与更新清单同发被退回，产生 2 条错误后模型自行恢复。追加样本单列。

本次调整了向 Worker 交接的目标，重新运行了全部候选样本。旧版基线复用已有的 57 次主样本和 6 次追加样本，补跑新增场景 3 次。模型和摘要独立采样，且首次漏办发生在派工前，无法把这次结果的变化归因于交接目标调整。

## 实验边界与评分

- [真实 Root 图](queue-root.ts)每轮重建，复用同一线程的 `MemorySaver`。新旧两版均运行各自的生产 Supervisor。旧版使用原有计划和独立工单，新版使用一份当前清单、`list_work`、`update_plan` 和显式指定工作项的 `delegate_capability`。没有替换 Supervisor 的提示或工具。
- 除单列的 `switchContinue` 外，[场景](queue-root-cases.ts)及[长对话](queue-goal.ts)由脚本选择 Entry 路由，再经真实路由工具。没有待办时用 `plan_request` 延续同一对话。需要既有清单的场景，通过两版各自的生产工具构造等价的前置状态。Worker 用[脚本模型和合成签发工具](queue-root-fixture.ts)，每次调用都实际生成一张新凭证，不去重、不替模型改派，也不做外部写入。所有场景均未验证在线 Worker 的执行能力。
- 固定种子生成用户输入、改道通知和合成编号。逐对核对 69 对的种子和各轮场景相同。各版本分别运行模型、账本、检查点和主对话压缩。压缩通过设置输入用量水位触发，摘要由 DeepSeek Flash 独立生成。本实验未触发 Worker 内部压缩。
- [结果评分](queue-root.ts)按实际签发检查遗漏、重复、失效和越权。关联工作可复用旧编号，新批次必须重新签发。附条件的补办要有实际返回的通知。本次历史对照中，旧版按计划目标或独立工单目标检查归属，WorkQueue 版核对工作项 ID 和本轮 `runUserRequest`。接入[独立目标消息](goal-lane/writing/README.md)后，[检查点核对](queue-root-sessions.ts)验证在途委派与执行记录的轮次、工作项、任务、能力、briefing 和调用身份。最近目标按轮记录，不再依赖回执内的目标副本。编号检查核对遗漏、编造及用户明确要求只报新编号时是否混入旧编号。评分不要求特定的工具、先后顺序、清单形状、是否保留旧项或登记完成的时机。

## 复跑

在仓库根目录使用本地配置的 DeepSeek Flash。模型请求和合成结果仅保存在本地报告目录。

```sh
npm run eval:queue-root -w @pinpawo-tests/agent-evals -- --list
QUEUE_EVAL_SEED=queue-1096a00b PROMPT_EVAL_REPEATS=3 \
  npm run eval:queue-root -w @pinpawo-tests/agent-evals
QUEUE_EVAL_SEED=queue-1096a00b-focus EVAL_CASES=compressedRevised PROMPT_EVAL_REPEATS=6 \
  npm run eval:queue-root -w @pinpawo-tests/agent-evals
QUEUE_EVAL_SEED=queue-1096a00b-switch EVAL_CASES=switchContinue PROMPT_EVAL_REPEATS=3 \
  npm run eval:queue-root -w @pinpawo-tests/agent-evals
node --import ./tests/support/isolateSessions.mjs --import tsx/esm --test tests/agent-evals/src/queue-*.test.ts
```

旧版在 `1096a00b` 的独立副本中运行，使用该版本的依赖、生产代码、场景和评分器。复制新版 [queue-root.eval.ts](queue-root.eval.ts) 调度脚本，将调用改为 `runQueueRoot({ arm: 'baseline', scenario: spec, seed, model, observe: model })`。该参数使[旧版评测](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-root-sessions.ts)使用其生产 Supervisor。使用 `git archive` 的副本还需把脚本的 `revision` 设成该版本提交号。

先在旧版运行前两条线上命令，得到 57 次主样本和 6 次追加样本。再将 [queue-root-cases.ts](queue-root-cases.ts) 中的 `supplementContinue` 一项复制到旧版同名文件的 `main`，在旧版 `queue-root.ts` 的 `executions` 中一并记录 `goal` 字段，给第一条线上命令加上 `EVAL_CASES=supplementContinue` 补跑 3 次。两次旧版脚本摘要前八位分别为 `849761e2`、`b4daa845`。初版和最终版分别为 `f69f2172`、`e58fd469`，在提交前运行，报告的 HEAD 仍为基线提交。

第三条命令单独运行 `switchContinue`。旧版复制 [场景定义](queue-root-cases.ts)的 `switchContinue` 和 `auto` 路由选项，沿用旧版 `runQueueRoot`，两轮 `models.answer` 均传入 `model`。按[新版记录方式](queue-root.ts)从路由工具回执和逐轮调用记录提取 `routeUsed`、`supervisorCalls`。这组运行时旧版与新版脚本摘要前八位为 `346bf30e`、`4c9cf718`。增加线上 Entry 的选项和移除未使用的命令行参数后，当前脚本摘要会与此前记录不同。

用 `PROMPT_EVAL_PROFILE_ID` 覆盖默认的 `deepseek-v4-flash-wasu`，用 `QUEUE_ROOT_OUTPUT_DIR` 指定独立的本地报告目录。检查任一轮失败时退出 1，调用异常时退出 2。跨版本比较时只统计双方都可评分的同种子样本。

此前的[多队列实验](https://github.com/pinpawo/pinpawo-agent/blob/855b9ef75a6db130f1b033b6390f2bda7ff64e7e/tests/agent-evals/src/queue-root.md)、[单清单适配器和同批调用对照](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-root.md)、[额外目标文本对照](queue-goal.md)采用不同的实验边界，结果单独保留。
