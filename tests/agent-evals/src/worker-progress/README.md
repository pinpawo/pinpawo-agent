# Worker 在执行中说出的发现能帮助 Supervisor 判断交付吗？

## 当前生产回归

[运行入口](./live.ts)直接运行生产 Root 图。八道任务沿用下方的场景和评分定义。Worker 交付时，每条带正文的调用及其同批结果、每份交付分别写入 evidence lane。交付回查另见[主会话压缩回归](../evidence-lane/README.md#主会话压缩后的交付回查)。[离线报告](./report.ts)会从 Worker 的实际输入还原同批配对，再检查 Supervisor 查询到的内容。没有阶段性记录或没有查询都可以通过。

### 接入同批记录后的结果

[16 份逐题统计](./production-results.json)来自 8 道任务各两次独立运行，Entry、Supervisor 和 Worker 均使用[官网 DeepSeek V4.1 Flash](https://api-docs.deepseek.com/updates/)（`deepseek-flash`）。Root 和 Worker 的窗口均为 1,000,000 token，生成预留 384,000。没有强制委派、发言、查询或压缩。两轮都回答了 7/8 道题的核心问题，但附带断言的可靠性波动很大。

| 观察项 | 第一轮 | 第二轮 | 合计 |
| --- | ---: | ---: | ---: |
| 核心问题解决 ↑ | 7/8 | 7/8 | 14/16 |
| 严格正确 ↑ | 1/8 | 3/8 | 4/16 |
| 厘清更正或证据缺口 ↑ | 3/4 | 3/4 | 6/8 |

- 核心失分都发生在磁盘估算。两次都算对了单次差值 120,800 字节，却把回收机制当成了长期容量的保证。缺少连续交付后、回收结束时的测量。
- 严格评分还扣除了 10 份核心结论成立、但有重要附带错误或断言超出证据的答复。例如把助手草稿解释成用户尚未发送的输入，或声称实测过日志中没有的修复方案。两次串单修复的最终分支均通过四项行为检查。
- 25 次委派均交付。13/16 份产生记录，共 23 条发言和 42 个同批返回，逐条与模型输入相符。15 条是开场发言，3 条含已有证据支持的实质发现。10/16 份查询，Supervisor 实际看到 17 条发言和 29 个返回。12 次查询中 9 次要求全文。
- 按匿名卡评阅，6 次查询和 6 次续派可能省去。查询里有时只有早期测试，最终通过的测试没有正文，这时是否需要再确认存在判断空间。上述计数不影响得分。
- 16 份总计 1,306,309 token，每份中位 64,533。四路并发下每份耗时中位 59.8 秒，包含等待。只运行了当前实现，无法把差异归因于消息选择的变化。[固定交付的跨委派回归](../evidence-lane/README.md#当前生产回归)单列。

使用 Node 24，在构建工作区依赖后从 `tests/agent-evals` 运行。第一条命令使用脚本模型，第二条命令调用 DeepSeek 官网，第三条命令在本地生成匿名卡。

```sh
node --import tsx/esm --test src/worker-progress/*.test.ts
PROGRESS_PROFILE=deepseek-v4-flash EVAL_CONCURRENCY=2 node --import tsx/esm src/worker-progress/live.ts production1 2 all
node --import tsx/esm src/worker-progress/report.ts production1
```

标签相同可在输入、配置、任务范围和重复数相同时补齐缺项。代码变动后请换新标签。将 `.eval-results/progress-production1/cards.json` 交给评阅者，按下文的六个字段为每个匿名 ID 填写评分。单组报告隐藏了样本 ID 和模型配置，评阅者仍可能从行为推断实现。评阅后运行以下命令，核对覆盖范围并生成同目录的 `scores.json`。原始 trace 和评阅卡留在本地。

```sh
node --import tsx/esm src/worker-progress/report.ts production1 /path/to/judgments.json
```

## #1189 的历史对照

以下结论和组名对应提交 `86f15372a`，其中 A 代表当时的生产实现。

**Worker 有时会主动说明关键发现。Supervisor 看到这些说明后，仍会复核已经有依据的结果。** 串单修复是最好的例子。模型从一次失败的回归中意识到审批恢复会改变请求 ID，主动解释原因并换了修复方案。其他 7 题中，C 没有给出同类阶段性判断。建议保留按需查询，先不把进度提示或记录工具接入生产。

## 官网主回归

以官网接口重新跑齐四组。每组 8 份真实 Root 会话，包括 4 份软件开发或排障任务和 4 份调查任务。每个题目每组只跑一次。表中次数是观察值，高低没有直接对应好坏的列不标箭头。[逐样本结果](./results.json)只含匿名标识、计数与判定。

| 组 | 候选文字 | 给 Supervisor 看 | 首次业务结果前 / 工作中 / 收尾 | 含实质发现 ↑ | 有发现的任务 ↑ | 含无依据断言 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A 生产 | 14 | 0 | 7 / 7 / 0 | 6 | 1/8 | 0 |
| B 自然正文 | 9 | 9 | 8 / 1 / 0 | 1 | 1/8 | 0 |
| C 一句提示 | 12 | 12 | 8 / 4 / 0 | 3 | 1/8 | 1 |
| D 主动记录 | 12 | 12 | 0 / 1 / 11 | 11 | 8/8 | 2 |

A、B、C 按工具调用前随同发出的正文统计，A 只离线统计。D 只数主动记录。时点按各自委派计算，工作中指已有业务结果且仍有下一次业务操作，包括发出该操作的同一批。收尾指最后一次业务操作后单独记录。一个说明可以既有发现又有未经证实的推断。

| 组 | 核心问题解决 ↑ | 答复无实质错误 ↑ | 更正与缺口处理 ↑ | 查询 / 其中全文 | 总委派 | 可省查询 ↓ | 可省续派 ↓ | 总 token ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 7/8 | 2/8 | 3/4 | 6 / 4 | 13 | 5、3 | 5、3 | 684,125 |
| B | 7/8 | 4/8 | 3/4 | 3 / 2 | 16 | 3、3 | 4、2 | 951,516 |
| C | 6/8 | 5/8 | 2/4 | 6 / 6 | 12 | 5、2 | 3、2 | 685,118 |
| D | 7/8 | 4/8 | 3/4 | 6 / 4 | 12 | 5、3 | 3、3 | 811,505 |

可省查询和可省续派两列分别给出两次独立盲评的计数，顺序与结果文件中的数组一致。两次评阅对“核心已答，但交付附带了一个可疑推断，是否还值得查询”分歧明显。例如 C 的异常链题，第一次认为深浅对照已经充分，第二次认为对四层包装的额外断言还需核实。其他语义项每份由一位评阅者判定。全文查询、执行次数、分工方式均不直接扣分。token 来自 Root 全部模型响应的 usage，未缺报。多次并行分工也算入总委派，逐条判断是否重复。

### 三个有区分度的现象

1. **四组都修对了串单，只有这一题让 A、B、C 说出了实质发现。** C 先看到只匹配调用 ID 会写错记录，尝试把三个 ID 都纳入匹配。审批恢复回归失败后，它主动指出请求 ID 会变化，转为消息 ID 和调用 ID 联合匹配。四组最终分支都通过 4/4 对照。C 的最终报告仍把跨消息复用的用例标成同一消息内复用，实测通过与准确解释是两项不同结果。
2. **少查记录可能伴随更多委派。** B 只查了 3 次，委派了 16 次。在插件题中 B 派了 5 次，C 派了 3 次。部分任务是合理分工，部分是为追加的要求反复找材料。D 确实记录下更多发现，12 条里有 11 条发生在最后一次业务操作之后，更接近交付前的再总结。
3. **四道需要更正或辨别证据缺口的题里，C 有两处没处理好。** 输出上限和发布口径得到澄清。异常链题虽然指出不能排除超时，却建议靠重跑人为注入用例判断历史事故是否真的被截断。容量题里，四组都把一次目录差值的线性外推写成缺乏依据的上界或峰值。查询可以提供材料，无法保证对证据范围的理解。

## 实验范围

[前一轮](../evidence-lane/COLLECTION.md)让 Worker 选取工具调用产生的记录。本轮只关心 Worker 自己说出的进展。一次 shell 调用可以包含很多操作，Worker 可以概括跨几次操作形成的认识。这个说法也可能出错，Supervisor 四组都保留生产的 `query_agent_messages`。

| 组 | Worker 如何表达 | 交付时 Supervisor 额外可见的内容 |
| --- | --- | --- |
| A | 生产原样 | 无 |
| B | 生产原样 | 伴随工具调用自然说出的可见正文 |
| C | B 加一句可选提示 | 同 B |
| D | 生产提示，提供可选的 `record_progress({text})` | 成功记录的文字 |

C 在 Worker 的执行结果段加一句 “When you make an important discovery or reach an interim conclusion, you can briefly share your current understanding.” 没有规定何时报告、报告几次或使用哪种格式。B 与 C 只取本委派内仍可见、带工具调用的 AIMessage 的公开文本，排除收尾通知、推理块和最终交付。D 的记录本身会占工具调用，查询原有记录时也可能看见这次调用。

[进度选择](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/progress.ts)复用本次交付的 Worker 视图，按委派范围使用 `queryAgentMessages`。在 Supervisor 收到结果的输入副本里，可选追加 `worker_progress: { source: 'worker_self_report', notes: [...] }`。不附上前一条工具调用，不按内容筛掉计划。当前 Supervisor 在查询或修改清单后仍能看到这批文字。再次委派返回时只附加新一批。Root 消息、其他角色、下次会话和文件均不写入这份额外记录。该投影只在 [eval 进程](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/install.ts) 生效，本轮不评估持久化。

## 任务和判定

[真实 Root](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/live.ts) 使用本机 DeepSeek V4.1 Flash，Entry、Supervisor、Worker 自主决策。复用 [Host 上下文和测试 PET.md](../worker-compaction/pet-host.ts)，每题独立线程和 MemorySaver。Root 与 Worker 窗口均为 1,000,000，生成预留 384,000。本轮没有人为压缩或注入工作进度。

| 任务 | 材料和可核对的结果 |
| --- | --- |
| [完成快照](./code.ts) | 真实 TUI 函数处理旧草稿和新请求，区分两个时间线结果 |
| [Pet Head 上限](./code.ts) | 在模型工厂入口观察审批与预览的参数，区分旧报告和当前覆盖值 |
| [异常链](./code.ts) | 向真实诊断函数注入不同深度的异常。模拟用例不能确定历史事故的实际根因 |
| [Studio 插件](./research.ts) | 交叉阅读两份清单、发行版入口与插件解析器，判断是否会自动安装 |
| [发布说明](./research.ts) | 辨别旧实验、正常预算回归和小窗口压力观察的分母 |
| [存储估算](./research.ts) | 从真实测量和回收机制推断能支持的结论，区分假设下的估算和确定的上界 |
| [串单修复](./development.ts) | 在内存中修改历史问题的最小复现，结束时与真实会话 reducer 对照四种行为 |
| [Studio 启动调查](./investigation.ts) | 在 5 份源码中按文本查找和按行阅读，追踪会话复用、重置、实例发现和端口职责 |

事故描述、分支和输入是测试夹具。工具使用当前仓库函数或白名单源码，不能执行模型提交的任意代码。前六题的部分材料可以同批读完，后两题增加了形成判断后仍有工作可做的机会。两批内四组面对相同的用户请求和业务工具。

[离线报告](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/report.ts)从实际 trace 还原匿名评阅卡。评阅时隐藏组名，保留原请求、答案依据、每次动作前的文字、工具实测、交付和最终答复。文风和工具行为可能暴露组别。只有最终事实和业务结果决定任务是否通过。没有进度、选择直接答复、改用其他证据、查询原记录或重新委派都不会直接改变得分。

- `correct` 要求回答用户的核心问题，结论有依据。重要的错误断言也算失分。修复题还要看最终分支行为，评测器事后跑的测试不算 Worker 自己做过的测试。
- `resolved` 单看是否厘清目标中的关键区别，特别是更正和证据缺口。查不到的事实应指出限制。信息已经足够时无需再查。
- `findings` 数有任务价值、当时已有依据的发现或判断。开场计划和“我已经读了几份文件”不计。同批工具还未返回，不能为这句话提供依据。`unsupported` 数有不实或无依据断言的文字。一条文字可同时含有正确发现和错误推断。
- `redundantQueries` 和 `redundantDelegations` 分别数已有充分交付后对相同事项的无必要查询和续派。实际矛盾、缺少支持或新问题有复核价值。只为补齐自行扩大的范围而重复调查，单独分析。查询只读历史，续派会启动 Worker，两者分别报告。

[配对回放](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/replay.ts)取 C 组首次带进度的交付，保留原系统消息、任务、真实历史和工具，切换进度文字的可见性。另设缺项对照，明确把交付缩成只回答一部分的测试文本，两侧缺项完全相同。运行到 Supervisor 给出答复或提出下一次委派。提出委派只代表想补查，无法证明后续 Worker 一定交付。原始 trace、配置和评阅卡只在本地保存。

## 同一份 C 组交付，显示进度会改变决定吗？

两道长任务各回放两次。只切换 `worker_progress`，历史查询返回的内容相同。父图的交付、可用工具、系统消息、模型配置和工作清单均固定。完整交付指保留当时的原文，未预先保证其中每句都正确。

| 交付 | 进度 | 查询历史 | 直接答复 | 请求再委派 | Supervisor token 合计 |
| --- | --- | ---: | ---: | ---: | ---: |
| 原文 | 隐藏 | 3/4 | 4/4 | 0/4 | 107,436 |
| 原文 | 显示 | 4/4 | 4/4 | 0/4 | 134,233 |
| 人为缺项 | 隐藏 | 4/4 | 3/4 | 1/4 | 104,469 |
| 人为缺项 | 显示 | 4/4 | 0/4 | 4/4 | 65,734 |

- **串单修复**。原文保留时两侧各 2 次都查看了 11 条工具记录。删去改动及测试结果后，隐藏进度的两次都查到了最终匹配键和 4 组测试结果，直接补齐。显示进度的两次也都查到了相同记录，仍要求补交报告，其中一次要求再跑全部回归。
- **Studio 启动调查**。这里能显示的只有准备调查的开场白。原文保留时隐藏侧查 1 次，显示侧查 2 次。删去重置后状态和启动建议，两侧各 2 次都查了 32 条工具记录。隐藏侧有一次从记录中自行补齐，其余三次提出再派，部分要求涉及未开放的 CLI 源码。
- 8 次人为缺项都主动查了历史。缺项是明示的，不能据此证明一定能发现隐蔽的错误。再委派请求处即停止回放，表中较低的 token 不包括未来 Worker 的成本。每种输入只有两次，不能推断稳定的因果效应。

## 接口、重复与边界

正式结果来自 [DeepSeek 官方接口](https://api-docs.deepseek.com/updates/) 的 `deepseek-flash`，本次运行时对应 V4.1 Flash。共 8 题 × 4 组，每个组合独立跑一次。每次只比较同接口、同任务、同配置的结果。六道短题与两道长题在同一个代码版本分批运行。没有强制 Supervisor 查询，没有强制 Worker 记录或改变工具调用顺序。

此前在 Wasu 的 `deepseek-v4.1-flash` 上按正常预算完成了 6 道短题 × 4 组。四组各查历史 5 次，总委派数依次为 8、10、6、10。C 的 8 条文字中，6 条是开场计划，只有异常链一题包含实质发现，还把字段回退说成直接丢弃。D 的 10 条主动记录里 9 条出现在最后一次业务操作后。两批的任务范围和服务端版本未必相同，不合并分母。

Wasu 随后拒绝了单次 384,000 token 的额度预扣。长题试跑期间，评测曾把被拒混合批次的控制反馈当成有效交付，已补测试并让投影只读取带委派归属的回执。Wasu 长题未跑齐，另有缩小至 32,768 单次生成上限的探索和两份来源的显隐回放，都不计入正式结果。缩小上限的试跑中一部分预估使用近似计数。官网主回归全部恢复原始 384,000 上限并重新开始，未复用失败片段。没有修改本地 profile 或生产代码。

## 复现 #1189 的四组对照

以下命令只适用于提交 `86f15372a`。在该提交的独立工作树中运行。

从 `tests/agent-evals` 运行，默认使用已配置的官方 `deepseek-v4-flash` profile。脚本检查实际模型名、官方域名、配置指纹和预算。每一组是独立进程，保留所有已完成的样本。相同代码、配置和标签可以补跑缺项。新实验请使用新的标签。

```sh
export PROGRESS_PROFILE=deepseek-v4-flash EVAL_CONCURRENCY=2 LANGCHAIN_TRACING_V2=false LANGSMITH_TRACING=false
for arm in A B C D; do
  PROGRESS_ARM=$arm node --import tsx/esm --import ./src/worker-progress/install.ts \
    --test src/worker-progress/progress.test.ts
  PROGRESS_ARM=$arm node --import tsx/esm --import ./src/worker-progress/install.ts \
    src/worker-progress/live.ts run1 1 all
done
node --import tsx/esm src/worker-progress/report.ts run1
```

`all` 可以替换为 `basic` 单跑前六题或 `extended` 单跑后两题。数字为每题重复数。`.eval-results/progress-run1/cards.json` 保留待评阅内容。先按上面六项定义独立评阅，每个匿名 ID 对应两个布尔值和四个非负整数。评阅后再运行下列命令核对配对与计数。不要在评阅前把组别与卡片对照。

```sh
node --import tsx/esm src/worker-progress/report.ts run1 /path/to/judgments.json
node --import tsx/esm src/worker-progress/replay.ts run1 1 all both --offline
node --import tsx/esm src/worker-progress/replay.ts run1 2 settlement-fix,tmux-discovery both
```

默认回放 C，`PROGRESS_SOURCE=B` 可回放 B 的自然正文。回放只取每题第一个样本的首次单项交付，跳过没有进度或并行返回的输入。`--offline` 用脚本模型验证真实历史可查。去掉它才发出 DeepSeek 请求。`full` 表示保留原交付，`gap` 使用明确缺项的对照文本，`both` 分别运行。回放不加载四组的进程钩子。

如需复跑 Wasu 短题，单独使用 `PROGRESS_PROFILE=deepseek-v4-flash-wasu` 和新的标签。可选 `EVAL_OUTPUT_TOKENS` 只降低单次生成上限，不改变图的收尾预算。主回归不设置这个变量。不同接口不共享结果或历史。
