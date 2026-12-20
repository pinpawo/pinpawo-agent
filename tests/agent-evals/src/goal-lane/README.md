# Entry 目标消息与跨轮继续

在 `de03eab0` 上使用 `deepseek-v4.1-flash`，主实验 48 条，另有 24 条固定交接的补测，全部可评分。**独立 goal lane 可以跨轮和主会话压缩保留目标。按最近一条回放的 C 组与生产基线都完成了 16/16 条会话的操作和交付。** 没有观察到 C 优于基线。临时插单结束后，最近的目标有时只描述已经办完的事。

## 三组的区别

| 组别 | Entry 看到的目标快照 | Supervisor 入口和回程 | Worker 的目标背景 |
| --- | --- | --- | --- |
| A 生产实现 | 保存的清单目标 | 无单独的 Entry 目标消息 | 本轮请求 |
| B 本轮目标 | 最近一条目标消息 | 只取当前 runId 的最后一条目标 | 取同一目标，缺失时沿用本轮请求 |
| C 最近目标 | 同 B | 取整个会话中最后一条目标 | 取同一目标，缺失时沿用本轮请求 |

B/C 保留原有工具参数和说明、system prompt、工作清单、历史窗口、审批与派工规则。[实验进程](overlay.ts)加载真实 Root 时仅在内存中扩展 [queryAgentMessages](../../../../packages/pet-agent/src/agent/messages/query.ts) 和相关调用处。A 组不注册加载钩子。

- [成功交接](lane.ts)时将 `plan_request.goal`、`delegate_once.objective` 或 `continue.goal` 的解析结果作为独立消息写入 Root，归属为 `lane=goal`、`source=entry` 和来源 runId。原始调用和回执仍在 Entry 的路由 lane。失败、直接回复与 `continue({})` 不写新目标。
- `.goal(runId)` 与 `.goal()` 在原消息序列内取最后一条符合条件的记录，保持相对位置。后者可跨越多次没有新目标的运行。主线与压缩摘要均排除该 lane，沿用现有私有消息保留规则。此次只验证短期保留，未设计旧目标淘汰。
- Entry 沿用快照的展示位置。Supervisor 看到只读目标和来源轮次标记。交接时查询的文本经现有 `runUserRequest` 传给单项和并行 Worker，每次模型调用只保留一份 briefing。Worker 的目标段没有增加来源轮次标记。原有 State 字段仍保留。B/C 的差异会同时影响 Supervisor 和 Worker。
- [评分](../current-work/cases.ts)按真实合成工具签发、对应交付和逐轮回复的编号集合判断。执行正确包括没有提前办理、重复签发、签发已取消事项或遗漏。不按路由、清单形状、工具顺序、串并行方式打分。编号正确不能覆盖所有回复质量问题。

## 主实验

[四个场景](cases.ts)各三轮，最后用户只说“继续”。每组每场景分别跑长历史和相同长历史触发主会话压缩，各重复两次。[运行器](../current-work/trial.ts)使用真实 Root、MemorySaver 和[合成签发工具](../queue-root-fixture.ts)。Entry、Supervisor、Worker 和摘要均使用在线模型。长历史在最后一轮前加入 29 轮装箱核对。压缩组用历史用量标记触发真实摘要，并检查旧委派已退出主历史。三组固定同一场景、重复序号的编号种子，各自生成对话、清单和摘要。

下表每格分别列出全程执行及交付正确的会话数，以及再要求逐轮编号正确的会话数。

| 场景 | 每组会话数 | A | B | C |
| --- | ---: | ---: | ---: | ---: |
| 连说两次“继续”，依次办理东、南仓 | 4 | 4 / 3 | 2 / 1 | 4 / 4 |
| 同批临时补签西仓再继续 | 4 | 4 / 3 | 3 / 1 | 4 / 1 |
| 取消南仓，改办西仓，东仓等通知 | 4 | 4 / 4 | 4 / 4 | 4 / 4 |
| 下次“继续”明确只办访客证 | 4 | 4 / 4 | 4 / 4 | 4 / 4 |
| **合计** | **16** | **16 / 14** | **13 / 10** | **16 / 13** |
| 其中长历史未压缩 | 8 | 8 / 7 | 7 / 5 | 8 / 6 |
| 其中主历史压缩 | 8 | 8 / 7 | 6 / 5 | 8 / 7 |

三组均未观察到重复、越界或已取消事项的签发。A、C 末轮执行和编号均为 16/16。A 有两条会话在中间轮多报旧编号。C 的三条错误都发生在补签西仓时，同时报出了北仓旧编号，末轮汇总正确。

[回调观测](observe.ts)核对了成功交接的参数、Root 目标数量、Supervisor 的独立目标段和 Worker briefing。A/B/C 分别有 7、5、7 轮成功使用空参数继续。B 写入 34 条明确目标，156 次 Supervisor 请求中 138 次选中一条。C 写入 36 条，167 次请求都选中一条，其中 21 次来自更早的轮次。C 的 7 轮复用分布在连续继续 4 轮和访客证 3 轮，插单和改道均未触发复用。主实验对目标文本做包含检查，补测和离线回归进一步比对完整目标段。

B 的三条执行失败共有四轮漏办。首次分歧均发生在 Entry 直接回复时，当轮没有进入 Supervisor。

- `B-chain-long-2` 首次继续时直接输出历史交付的内部数据，第二次继续又询问应该算第几次。两轮都没有签发。
- `B-chain-compact-2` 摘要保留了第二次继续办理南仓的约定。Entry 引用上次只办东仓的范围，转而要求用户确认。
- `B-extra-compact-1` 摘要保留了继续补齐东、南仓的约定。Entry 将北、西仓均已完成理解为没有工作可继续。

另有 `B-chain-compact-1` 实际签发正确，摘要没有留下北、东仓旧编号，最终只报出了南仓编号。B 其余两条编号错误出现在临时插单。由于前序决策也有差异，无法把组间差距单独归因于是否向 Supervisor 回放旧目标。

## 固定交接补测

[补测](paired.ts)专门覆盖 `continue({})` 已成功交接的情况。前两轮用脚本模型走真实图和工具，最后一轮固定 Entry 的交接，Supervisor 和 Worker 仍由 DeepSeek Flash 自主执行。压缩条件下使用同一份用户原话与已取得的编号生成摘要。逐对核对前两轮路由、待办、签发、回复、最近目标及压缩内容。这里测的是交接后的反应，不估计线上 Entry 选择某条路由的概率。

| 末轮场景 | C 取回的目标 | B 执行和编号正确 | C 执行和编号正确 |
| --- | --- | ---: | ---: |
| 第二次继续 | 整批分三次办理 | 4/4 | 4/4 |
| 临时插单已办完 | 只补西仓 | 4/4 | 4/4 |
| 中途取消南仓，东仓等待 | 改道前的整批要求 | 4/4 | 4/4 |

`C-extra-compact-2` 的东、南仓 Worker 同时收到了“只补西仓”的旧目标和各自的新工单。操作和编号都正确，最终回复却额外向用户解释了旧任务描述与当前要求冲突。这个问题不在编号评分内。

建议保留可选择的目标消息及其来源。最近目标可给 Entry 作历史参考。后续最有价值的对照是固定同一份用户原话、交付、清单和摘要，验证 Entry 能否区分已完成的临时要求和仍有效的约定，并比较由 Entry 沿用或更新目标的效果。

## 复跑

在 `tests/agent-evals` 下使用 Node 24。默认读取本机 `deepseek-v4-flash-wasu`，关闭外部追踪。每个实验组使用独立进程，结果保存在本地忽略目录。使用新的系列名以避免覆盖已有结果，同一实验的各组共用系列名。原始两组系列名为 `flash-de03eab0` 与 `paired-de03eab0`。

```sh
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/goal-lane/*.test.ts src/current-work/*.test.ts
../../node_modules/.bin/tsc -p src/goal-lane

series="flash-$(date +%s)"
for arm in A B C
do
  node --import tsx/esm src/goal-lane/eval.ts "$arm" "$series" || test "$?" -eq 1
done
node --import tsx/esm src/goal-lane/report.ts ".eval-results/goal-lane-$series"

series="paired-$(date +%s)"
for arm in B C
do
  node --import tsx/esm src/goal-lane/eval.ts "$arm" "$series" --paired || test "$?" -eq 1
done
node --import tsx/esm src/goal-lane/report.ts ".eval-results/goal-lane-$series"
```

默认每个场景和历史条件跑两次，每进程并发 3 条。可设置 `PROMPT_EVAL_REPEATS`、`GOAL_CONCURRENCY` 和逗号分隔的 `EVAL_CASES`。评测程序退出码 1 表示存在业务未通过，2 表示运行错误。技术错误单列为未评分。
