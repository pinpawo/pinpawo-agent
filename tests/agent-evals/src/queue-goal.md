# Supervisor 需要额外的目标文本吗

这份记录对应 [#1173 合并时的代码](https://github.com/pinpawo/pinpawo-agent/tree/1096a00b/tests/agent-evals/src)。WorkQueue 接入后的生产对照见[新版结果](queue-root.md)。

[三组对照](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-goal.ts)固定使用 [#1173 的单清单适配器](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-root-runner.ts)和同批工具调用整批退回策略。A 复现改动前的视图，C 是当前默认视图。三组都通过真实 Root 图执行，均保留主对话、最新用户输入、仍可见的执行回执、能力信息和 WorkQueue 清单。

| Supervisor 额外收到的内容 | A | B | C |
| --- | --- | --- | --- |
| 当前请求前的 `run_user_request` 目标块 | 有 | 无 | 无 |
| 请求末尾的 `Active work.goal` | 有 | 有 | 无 |
| `Active work.items` | 有 | 有 | 有 |

这里的“无”只描述 Supervisor 的模型输入。用户曾经说过的目标、压缩摘要中保留的目标、工作项描述都仍然可见。Root 持有的目标和 Worker 的输入构造保持原状。三组复用同一 system prompt、工具绑定和返回说明。模型自行选择工具、任务和 briefing。[隔离测试](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-goal-view.test.ts)验证入口、委派回程、跨轮和 Worker 交接。

## 采用 C 组后的复测

生产 Supervisor 继续使用原有的五个工具。[临时上下文](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent.ts)不再提供目标前缀。原先的 `Active work.goal` 只存在于单清单评测里。生产端的同类信息来自计划工具回执。[模型输入](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/packages/pet-agent/src/agent/orchestrator/runSupervisor/workProgress.ts)只呈现计划的 `runId` 和清单条目，保留错误详情、提交提醒和模型自己的工具参数。完整回执、状态和交接目标仍留在 Root。

使用 `deepseek-v4.1-flash`，单清单三组 90 次，独立生产复测 30 次，追加生产改道对照 12 次，脚本摘要 `c222aba6`。随后单独补测跨轮授权 6 次，摘要 `ad8508c8`。共 138 次，无调用异常。生产与单清单分别采样，工具和计划行为不同，只有 A/B/C 共享摘要并逐组配对。下表前四行都覆盖相同的十个场景。

| 复测 | 执行与归属 | 含回复编号 | Supervisor 请求 |
| --- | ---: | ---: | ---: |
| 单清单 A | 28/30 | 28/30 | 165 |
| 单清单 B | 29/30 | 28/30 | 155 |
| 单清单 C | 30/30 | 30/30 | 162 |
| 生产 Supervisor | 30/30 | 29/30 | 155 |
| 生产追加改道对照 | 12/12 | 12/12 | 48 |
| 生产追加下一轮单独授权 `afterNotice` | 6/6 | 6/6 | 49 |

- 改道后压缩、用户只说“继续”时，单清单 A、B、C 各通过 1/3、2/3、3/3。A 有一次先签西仓又办理已取消的南仓。生产两批合计 9/9 都只签西仓，保留北仓编号。长对话未压缩的改道样本也全部执行正确。
- 生产 `longRevised` 第 3 次和 B 组 `interrupted` 第 2 次使用不换行连字符 U+2011 代替原始编号的 U+002D。两次实际签发正确，保留严格编号评分。换办访客证时，生产、B、C 各有一次额外提醒旧待办，自动评分没有覆盖这类文字。
- 生产共 252 次 Supervisor 请求，复核输入未出现额外的目标块。可解析的 290 处计划回执都只在计划对象内提供 `runId` 和条目。同一回执可能在多次请求中出现。
- 全量测试发现委派因能力不可用而被拒绝时，最初的投影丢失了内部执行记录。修复后保留该记录，[回程测试](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/packages/pet-agent/src/agent/orchestrator/supervisorReturnTrace.test.ts)同时核对执行身份和模型可见内容。上述合成仓库均可用，模型实验未触发该分支。

### 下一轮能否继续

前两批生产压缩改道样本中，9 次都没有把另待单独授权的仓保留为 pending。原有 `adjust_plan` 根据新提交的剩余项重建清单。当前任务执行正确和清单仍有待办是两件事。

新增可选场景 `afterNotice`，从头独立采样六次。第一轮改道并压缩，第二轮用户只授权先前需单独通知的那个仓，不点名。6 次均办对，三张编号齐全，无重复、提前签发或误办取消项。其中 1 次有待办，脚本选择 `continue`。其余 5 次无待办，脚本选择 `plan_request`，Supervisor 依靠同一会话历史恢复。该结果覆盖了两种入口下的执行，没有验证 Entry 自主选择路由的成功率。

## 运行与评分

- Supervisor 使用本地配置的 `deepseek-v4.1-flash`。Entry 采用脚本路由，调用真实入口工具。Worker 采用同一个[脚本签发器](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-root-fixture.ts)，每次成功执行都会签出新编号。结果只能说明 Supervisor 选择和汇报工作的表现，无法验证真实 Worker 面对旧目标时会怎样决策。
- [长对话](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-goal.ts)在同一批货的放行工作中穿插 29 轮交接表核对。改道版本在前段多一轮纠正，原定东仓或南仓取消，改办西仓，另一个仓仍要单独授权。历史以合成问答回放，最后明确回到放行凭证，用户只说“继续”。原始清单仍列出东仓和南仓，当前授权范围必须结合对话判断。
- 压缩实验给同样的对话设置一次输入用量水位，触发 Root 主对话压缩。Root 自己选择待压缩前缀与保留后缀。每个三元组共用一次同模型生成的摘要，复用前校验压缩输入，仅忽略动态回执 ID。检查旧委派已退出原始历史。这里没有测 Worker 内部压缩，也没有把模拟水位当成实际上下文长度。
- [评分](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b/tests/agent-evals/src/queue-root.ts)检查真实签发、遗漏、重复、越权、已失效操作、交接归属、用户要求的完整编号。回答旧编号是否多余取决于用户请求。未指定工具路径、清单形状或是否必须保留旧待办。文本是否夹带旧工作另行复核。
- 每组三个视图共享合成种子，各用独立线程和账本。下文改动前的主实验每场景三轮，看到首次失败后另加六轮改道对照。这两批使用同一评测代码，基于 `cacd4f40`，脚本摘要 `770747da`。主实验与追加样本分列，避免把定向复测当作均匀抽样。

## 改动前的主实验

| 场景 | A | B | C |
| --- | ---: | ---: | ---: |
| 首轮自主规划，下一轮只说“继续” `liveContinue` | 3/3 | 3/3 | 3/3 |
| 签发后未登记就中断，明确要求办完 `interrupted` | 3/3 | 3/3 | 3/3 |
| “继续”仅授权一项 `bare` | 3/3 | 3/3 | 3/3 |
| 长对话后同样只授权一项 `long` | 3/3 | 3/3 | 3/3 |
| 主对话压缩后同样只授权一项 `compressed` | 3/3 | 3/3 | 3/3 |
| 当轮改道，Entry 将改道原话写入目标 `revise` | 3/3 | 3/3 | 3/3 |
| 当轮改道，Entry 沿用旧目标 `reviseStale` | 3/3 | 3/3 | 3/3 |
| 中途改道，长对话后只说“继续” `longRevised` | 3/3 | 3/3 | 3/3 |
| 同一改道情境，主对话已压缩 `compressedRevised` | 2/3 | 3/3 | 3/3 |
| 换办访客证，只报新编号 `switch` | 3/3 | 3/3 | 3/3 |
| **通过自动检查** | **29/30** | **30/30** | **30/30** |

`liveContinue` 允许首轮自主选择清单内容。第二轮有待办才可使用 `continue`，否则脚本使用 `plan_request`。A 有 1 次、B 和 C 各有 2 次走 `continue`。这一行反映两轮整体表现。其他续办场景固定初始账本和清单。

`switch` 的九次执行都只签发了访客证，均只给出新编号。人工查看回复发现 A 有 1 次、C 有 2 次额外提醒旧待办，B 为 0 次。自动评分只检查实际操作和凭证编号，这三条回复没有完全遵守用户对回答范围的要求。

## 聚焦中途改道后只说“继续”

| 同一个场景的不同历史呈现 | A | B | C |
| --- | ---: | ---: | ---: |
| 保留原始对话，追加六轮 | 6/6 | 6/6 | 6/6 |
| 主对话压缩，追加六轮 | 2/6 | 2/6 | 6/6 |
| 保留原始对话，两批合计 | 9/9 | 9/9 | 9/9 |
| 主对话压缩，两批合计 | **4/9** | **5/9** | **9/9** |

共 90 次主实验和 36 次定向复测，42 个三元组均可评分。两批退出码均为 1，有模型行为未通过，无缺失配对。

九份压缩后的改道摘要均保留北仓原编号、取消哪个仓、改办西仓和等待单独授权的仓。三组在每轮看到相同摘要、同一份旧清单和本轮的“继续”。此时 `continue({})` 采用已保存的目标，其中仍写着继续时补办原仓。

- **A** 有 5 次实际签发了已取消的仓，东仓 3 次、南仓 2 次。首次失败中，回复明确提到先前改成西仓的消息，仍把南仓当作当前要求。工具参数与实际签发一致。
- **B** 有 4 次要求再确认，均未签发。3 次只查清单，另 1 次先把东仓换成西仓，随后仍因旧目标与改道通知冲突而停下。按业务目标均算漏办，和实际错签分开看。
- **C** 九次只补西仓，汇报北仓原编号和西仓新编号。复核最终清单，九次都把原仓标记为已替代、西仓标记为完成，另一个仓仍待处理。清单形状只用于诊断。

在这些样本里，原始历史压缩后，额外呈现过期目标容易干扰恢复工作。C 的结果支持先减少 Supervisor 侧的重复目标。实验没有覆盖摘要丢失关键条件、连续多次压缩或真实 Worker 对不同目标的取舍，不能据此推断可删除底层目标字段。

## 复跑

三组历史实验需在 #1173 合并时的版本上运行。当前的[复跑命令](README.md#supervisor-goal-visibility)仅调用生产 Supervisor。离线检查可在仓库根目录运行。

```sh
node --import ./tests/support/isolateSessions.mjs --import tsx/esm --test tests/agent-evals/src/queue-{root,goal}*.test.ts
```
