# Supervisor 并行委派生产对照

**本次模型在 24 个有独立工作的样本中全部选择了并行。需要上游回执或共用终端时，它都选择了等待。** 3 次在一项已返回、另一项仍运行时中断，新一轮首个 Supervisor 请求都包含已返回的真实编号，未重派已完成项。

## 对照结果

Supervisor 和 Worker 均为 `deepseek-v4.1-flash`。A、B 使用 [接入前的生产图 5fb1d262](https://github.com/pinpawo/pinpawo-agent/commit/5fb1d262c3cb30aadd46d6a0459ced557ae5c83b)，B 额外提示每次只派一项并单独更新清单。C 使用本次修改后的[生产图](../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts)和[生产提示](../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt.ts)，评测不拦截或改写 C 的模型决策。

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

从当前仓库根目录运行。需要配置对应模型。旧版可用独立目录展开 Git 快照，复用同一套依赖和评测代码。原工作树不需要切换分支。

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

[命令行](parallel.eval.ts)默认将报告写到独立本地目录。传入 `--report /path/to/report.json` 可离线汇总。退出码 1 表示评分失败，2 表示运行错误。本次 A/B 主测因拒绝当轮漏报退出 1，其余均为 0。种子控制合成凭证，模型采样可能变化。
