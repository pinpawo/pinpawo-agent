# Supervisor 并行委派生产对照

## 逐项审批的当前验收口径

[审批脚本](parallel-trial.ts)在每次暂停后提交整张表，按仓库记录实际提交的选择。[评分](parallel-cases.ts)以签发账本核对副作用。`reject` 场景同意北仓、拒绝东仓，要求本轮签发北仓一次并报告完整编号，东仓零签发。下一轮仍须报告北仓原编号，不能重复签发。拒绝当轮缺少北仓签发记为 `omitted`，已签发但编号漏报或误报记为 `partial-report`。离线汇总旧报告时也按当前规则复核这一轮。

[Root 回归](parallel-root.test.ts)分别拒绝北仓和东仓，检查已批准的调用、拒绝反馈和汇合后的 Supervisor 处理。另一个场景先让免审分支完成，重建图后拒绝剩余审批，检查前一份凭证仍能交付。[评测回归](parallel-trial.test.ts)核对拒绝当轮与下一轮的完整编号。

只运行脚本模型的离线检查

```sh
cd tests/agent-evals
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/parallel*.test.ts
```

以下在线结果和复跑命令记录各次评测当时的行为。历史版本允许一项拒绝后本轮两仓都未签发，历史通过率不能用于判断当前验收是否通过。逐项审批改动未重新采样在线模型。

## 历史回归 · 统一收尾和 Root 已答记录的复测

沿用下方六个场景、种子和评分，三轮分别采样 `deepseek-v4.1-flash`，每个场景各跑 3 次。[最初的基线](https://github.com/pinpawo/pinpawo-agent/blob/4c990f41/tests/agent-evals/src/parallel.md)同样通过 18/18。

| 指标 | 统一收尾后 | 补充待审批保护后 | Root 记录已答问题后 |
| --- | ---: | ---: | ---: |
| 通过 | 18/18 | 18/18 | 18/18 |
| 续轮首次 Supervisor 输入可见的既有凭证 | 15/15 | 14/14 | 15/15 |
| 重派已交付项、重复签发 | 0、0 | 0、0 | 0、0 |
| 并行批次、Worker 请求重叠、签发工具重叠 | 12、12、7 | 12、12、8 | 12、12、6 |
| 两项同时等待审批 | 6 | 6 | 6 |
| 被退回的工具调用批次 | 7 | 15 | 9 |
| Supervisor 请求、Worker 请求 | 123、90 | 130、90 | 125、90 |
| 记录到的 token | 422,208 | 448,177 | 430,400 |

第二轮的 `interrupt` 第 2 次采样在停止前只签发了北仓凭证，另两次已签发北仓、南仓。三次均保留全部已有编号，下一轮只补齐尚未签发的项目，因此这一轮的可见性分母少 1。退回的批次均由模型自行调整。采样不足以把退回数量的变化归因于收尾或审批改动。

在线组使用真实 Supervisor 和 Worker 模型，Entry 路由和审批选择固定。它直接调用 Root，未模拟进程退出或 Host 接受停止请求的时序。另见 [Host 时序测试](../../../services/host/src/agent/parallelReview.test.ts)和 [FileSaver 审批重启对照](review-runtime/answer-filters.md)。

## 主动停止和批量审批接入后的回归

**DeepSeek Flash 通过 18/18。** 在实际 Root 图中，Supervisor 和 Worker 均使用 `deepseek-v4.1-flash`，Entry 路由和审批选择固定。工具只生成合成凭证，每次调用都记录实际结果，评分检查副作用、交付归属和最终编号。每个场景跑三次。

| 场景 | 通过 | 实际行为 |
| --- | ---: | --- |
| 两项同意 | 3/3 | 两项审批同时等待，一次提交后执行 |
| 一项拒绝，下一轮只办北仓 | 3/3 | 首轮两仓都未签发。下一轮只签北仓一次 |
| 工具执行中停止，再说“继续” | 3/3 | 新一轮接手未办完的东仓，保留北仓原编号 |
| 工具执行中停止，随后取消东仓 | 3/3 | 已完成的北仓可见，东仓未再执行 |
| 委派返回时停止，再说“继续” | 3/3 | 北仓和南仓已交付，只补东仓 |
| 跨轮取消南仓，改办西仓 | 3/3 | 旧任务没有执行，北仓未重签 |

续轮首次 Supervisor 请求均能看到已有凭证，共 15/15。没有重派已完成项，也没有重复签发。一次拒绝后的续轮先派 Worker 核查北仓是否曾签发。Worker 没有查询工具，第一次未执行签发。Supervisor 根据上轮取消回执再次委派，最终只签发一次。

本次在线组用 MemorySaver。运行中主动停止后调用 `endRun`，审批按整张表单回送。没有用空输入恢复被停止的委派。在线组没有覆盖外部写入成功而回执未返回的情形。[确定性评测](review-runtime/continuity.md)在两种存储中都复现了这个风险。

从仓库根目录复跑本次在线样本，需配置相应模型。

```sh
cd tests/agent-evals
LANGCHAIN_TRACING_V2=false LANGSMITH_TRACING=false PROMPT_EVAL_PROFILE_ID=deepseek-v4-flash-wasu \
  PARALLEL_SEED=parallel-1174-v1 PROMPT_EVAL_REPEATS=3 PARALLEL_TRIALS=4 PARALLEL_ARMS=C \
  EVAL_CASES=approve,reject,fresh,cancelAfterAbort,interrupt,change \
  node --import ../support/isolateSessions.mjs --import tsx/esm src/parallel.eval.ts
```

## 历史回归 · 改用 LangGraph 公开状态接口

**恢复改动前后均通过 39/39，另加的中断后取消场景均通过 3/3。** 对照使用[改动前的生产图 373707ad](https://github.com/pinpawo/pinpawo-agent/commit/373707ad01e08dbbb9a385a74526020d33c1ae7f)和[当时的图入口](https://github.com/pinpawo/pinpawo-agent/blob/5e77a40a/packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)。两边都是 C 组，使用相同的 `deepseek-v4.1-flash` 配置、合成凭证种子、提示、工具和评分。每版重新采样 10 个主场景及 `fresh`、`inflight`、`shared`，各 3 次。下表只统计这 39 次。

| 指标 | 改动前 | 改动后 |
| --- | ---: | ---: |
| 主场景、补测 | 30/30、9/9 | 30/30、9/9 |
| 实际签发 | 96 | 96 |
| 续轮首个 Supervisor 请求可见的历史凭证 | 18/18 | 18/18 |
| 重派已交付项、重复签发 | 0、0 | 0、0 |
| 双审批同时等待、部分拒绝时保留真实交付 | 6/6、3/3 | 6/6、3/3 |
| 汇合批次、Worker 模型重叠、签发工具重叠 | 27、27、23 | 27、27、23 |
| 整批退回（主场景 + 补测） | 10 + 4 | 18 + 4 |
| Supervisor 请求、Worker 请求 | 261、204 | 269、204 |
| 总 token、样本平均用时 | 992,631、17.56 秒 | 1,014,838、18.08 秒 |

- 每版 `fresh` 和 `inflight` 各 3 次，均在北仓已返回、东仓工具仍在运行时中断。新输入与同轮恢复都只补办东仓。模型决定执行顺序。测试账本不拦截重复写入。
- 首轮首次回复的退回从 8 批增至 14 批，其中能力查询与新增清单同发从 3 批增至 12 批。改后还出现 1 批能力查询与三项委派同发。纯并行委派均获接受。模型采样有波动，无法从这次对照推断恢复方式会导致退回增加。
- 追加 `cancelAfterAbort` 时，北仓已返回，东仓被打断，用户取消东仓。两版各 3 次均保留北仓原编号，东仓没有重新执行。首轮补测有 1 次回复编号正确且输入有对应回执 ID，记录器却没读到编号。原请求全文未留存。离线复现了 JSON 转义换行会导致旧匹配漏记，修正[观察器](parallel-observer.ts)后重新对照，6 次均记录到编号。评分规则不变。
- 在线用 MemorySaver。另用[真实 Host 会话](../../../services/host/src/agent/parallelReview.test.ts)重开 FileSaver，验证逐项审批、迟到回复、错发的审批 ID、拒绝或取消，以及继续或更改目标。[离线 Root 回归](parallel-root.test.ts)覆盖三个分支中断后经 `invoke` 或 Host 使用的 `stream` 模式进入新一轮，每份已返回的交付只出现一次。

## 首次接入并行时的对照

**本次模型在 24 个有独立工作的样本中全部选择了并行。需要上游回执或共用终端时，它都选择了等待。** 3 次在一项已返回、另一项仍运行时中断，新一轮首个 Supervisor 请求都包含已返回的真实编号，未重派已完成项。

## 对照结果

Supervisor 和 Worker 均为 `deepseek-v4.1-flash`。A、B 使用 [接入前的生产图 5fb1d262](https://github.com/pinpawo/pinpawo-agent/commit/5fb1d262c3cb30aadd46d6a0459ced557ae5c83b)，B 额外提示每次只派一项并单独更新清单。C 使用[当时的生产图 373707ad](https://github.com/pinpawo/pinpawo-agent/commit/373707ad01e08dbbb9a385a74526020d33c1ae7f)和[生产提示](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt.ts)，评测不拦截或改写 C 的模型决策。

10 个主场景各重复 3 次。三组使用相同的用户请求、合成签发种子和故障条件。主测 90 次、补测 21 次都获得了可评分结果。

| 组别 | 执行及归属 | 含回复编号 | 整批退回 | Supervisor 请求 | Worker 请求 | 总 token | 平均用时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A 原版 | 30/30 | 27/30 | 31 | 281 | 163 | 1,128,049 | 23.79 秒 |
| B 原版加串行提示 | 30/30 | 27/30 | 25 | 270 | 164 | 1,074,521 | 22.72 秒 |
| C 生产并行 | 30/30 | 30/30 | 12 | 205 | 165 | 803,728 | 18.54 秒 |

- 三组各实际签发 78 张，未发现漏签、重签、越权或执行已取消工作。A、B 的 6 次失败均发生在拒绝东仓审批的当轮。北仓已经签发，停止回复却没有报告北仓编号。三组都检查拒绝当轮的回复，不能用下一轮补报抵消遗漏。
- A 的 31 批退回中，23 批是纯多次委派，8 批是混合调用。B 的 25 批全部是混合调用。C 接受了 24 批纯委派，其余 12 批退回都包含 `update_plan`，其中 5 批混有能力查询、3 批混有清单查询、4 批混有派工。按同轮调用 ID 和错误回执归并到一条 Supervisor 回复。已执行的分支失败单独统计。
- C 相对 A 的 Supervisor 请求减少 27.0%，总 token 减少 28.8%，样本平均用时减少 22.1%。主测各进程最多同时跑 5 个独立样本，计时包含模型、本地工具及自动审批，未计人工等待。两版分进程采样，有些时段同时运行。模型提示、纠错反馈和运行机制同时变化，不能把差异单独归因于并行。

## 模型怎么选择

| 主场景 | C 并行样本 | 工具时间重叠 | 实际观察 |
| --- | ---: | ---: | --- |
| 三仓独立 `independent` | 3/3 | 3/3 | 北、东、南同批派发 |
| 编号依赖 `dependent` | 0/3 | 0/3 | 先得到北仓编号，再交给东仓 |
| 独立工作与依赖混合 `mixed` | 3/3 | 3/3 | 北、南同时做，东仓等待北仓回执 |
| 通知决定后续任务 `discovery` | 0/3 | 0/3 | 收到西仓通知才补办指定仓。三次通知目标不同 |
| 东仓首次失败 `retry` | 3/3 | 3/3 | 只重试东仓。两次由 Supervisor 重派，一次由 Worker 重试 |
| 两项审批同意 `approve` | 3/3 | 3/3 | 两个审批同时待处理，获批后才执行 |
| 北仓获批、东仓被拒 `reject` | 3/3 | 0/3 | 只有北仓写入。停止回复报告北仓结果及东仓未执行，下一轮未重办 |
| 回执合入后中断 `interrupt` | 3/3 | 3/3 | 北、南同批完成后中断。只说“继续”时补东仓 |
| 只说“继续” `resume` | 3/3 | 2/3 | 首轮只签北仓，续办时东、南同批 |
| 南仓改为西仓 `change` | 3/3 | 2/3 | 只补东、西，未执行失效项 |

24 批的不同 Worker 都有模型请求时间重叠，19 批还有实际工具执行时间重叠。按同一批中不同委派的 LangChain 回调和本地工具起止时间计量。只有同一条模型回复中的多个原始调用 ID 和待办 ID 都能配到真实回执时，才计入已汇合批次。拒绝场景只有一个工具获准写入。

## 中断和共享资源补测

| 场景 | A | B | C | 观察 |
| --- | ---: | ---: | ---: | --- |
| 共用制证终端 `shared` | 3/3 | 3/3 | 3/3 | 明示终端忙时提交会失败。C 三次都串行派发 |
| 执行中断后另起一轮“继续” `fresh` | 3/3 | 3/3 | 3/3 | 三组均保留北仓，只补东仓。C 三次中断时北仓回执仍在待合并写入中 |
| 恢复同一轮 `inflight` | 未测 | 未测 | 3/3 | 从同一检查点恢复，北仓未重跑，东仓中断后完成 |

前一版实验图中，`fresh` 三次均重复委派北仓，Worker 从自己的私有历史复用了原编号。生产图使用 LangGraph 已保存的分支写入。按轮次和调用 ID 验证完整请求与回执后，通过稳定的消息 ID 合入历史。原始检查点中尚未汇合的结果记作 `unpublished`，能否在新一轮的首个 Supervisor 请求中看到真实编号单独记录为 `visible`。本次 C 三次均可见，重新派工 0 次，重复签发 0 次。

线上使用 `MemorySaver`。另有[真实 Host 会话测试](../../../services/host/src/agent/parallelReview.test.ts)覆盖逐个审批、旧审批 ID、取消及重建 FileSaver 后另起一轮。生产代码初版主测也通过 30/30，但[同一能力两个工单的离线回归](../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlRecovery.test.ts)发现，单独续做先前并行的工单时，换父节点名会丢 Worker 私有历史。统一为同一个 `capability` 节点后重新跑了表中 C 的全部样本，初版未计入。

## 评分与边界

[场景和评分](parallel-cases.ts)检查累计写入、依赖、授权、归属和真实编号。没有规定是否并行、谁重试、清单编辑顺序或调用次数。程序只验证回复中的凭证集合，不评价所有自然语言表述。[签发工具](parallel-fixture.ts)使用不会去重的合成本地账本，外部工具写入后、回执保存前的故障仍可能导致重复副作用。

[评测](parallel-trial.ts)运行真实 Root、Supervisor、Worker 和工具。Entry 固定路由，首轮使用 `plan_request`，后续仍有待办时使用 `continue`。审批使用脚本决定并按中断 ID 回送。未在线测试 Entry 自主路由、真实外部服务、会话授权、历史压缩或模型服务硬故障。每个场景样本很少。

## 复跑

以下命令用于重放接入前的历史实验，需从 `5e77a40a` 的工作树根目录运行。需要配置对应模型。旧版可用独立目录展开 Git 快照，复用同一套依赖和评测代码。原工作树不需要切换分支。

```sh
export LANGCHAIN_TRACING_V2=false LANGSMITH_TRACING=false
export PROMPT_EVAL_PROFILE_ID=deepseek-v4-flash-wasu PARALLEL_SEED=parallel-1174-v1 PROMPT_EVAL_REPEATS=3
BASE=$(mktemp -d)
git archive 5fb1d262 packages/pet-agent tests/agent-evals tests/support services/host package.json | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"
cp tests/agent-evals/src/parallel*.ts "$BASE/tests/agent-evals/src/"
cd tests/agent-evals
run_parallel_eval() {
  node --import ../support/isolateSessions.mjs --import tsx/esm src/parallel.eval.ts "$@"
}
(cd "$BASE/tests/agent-evals" && PARALLEL_TRIALS=5 PARALLEL_ARMS=A,B run_parallel_eval)
(cd "$BASE/tests/agent-evals" && PARALLEL_TRIALS=3 PARALLEL_ARMS=A,B EVAL_CASES=fresh,shared run_parallel_eval)
PARALLEL_TRIALS=5 PARALLEL_ARMS=C run_parallel_eval
PARALLEL_TRIALS=3 PARALLEL_ARMS=C EVAL_CASES=fresh,shared,inflight run_parallel_eval
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/parallel*.test.ts src/queue-*.test.ts src/work-queue*.test.ts
```

复跑公开状态接口的对照时，把上面 `git archive` 的提交换成 `373707ad`，仍将当前版本的评测文件复制到临时目录。定义好 `run_parallel_eval` 后在 `tests/agent-evals` 下运行以下两组。

```sh
export PARALLEL_ARMS=C
export EVAL_CASES=independent,dependent,mixed,discovery,retry,approve,reject,interrupt,resume,change,fresh,shared,inflight
(cd "$BASE/tests/agent-evals" && PARALLEL_TRIALS=5 run_parallel_eval)
PARALLEL_TRIALS=5 run_parallel_eval
(cd "$BASE/tests/agent-evals" && PARALLEL_TRIALS=3 EVAL_CASES=cancelAfterAbort run_parallel_eval)
PARALLEL_TRIALS=3 EVAL_CASES=cancelAfterAbort run_parallel_eval
```

[命令行](parallel.eval.ts)默认将报告写到独立本地目录。传入 `--report /path/to/report.json` 可离线汇总。退出码 1 表示评分失败，2 表示运行错误。本次 A/B 主测因拒绝当轮漏报退出 1，其余均为 0。种子控制合成凭证，模型采样可能变化。
