# Worker 系统提示中上层角色说明的影响

在 [#1184](https://github.com/pinpawo/pinpawo-agent/pull/1184) 的 `769104e7` 上，以 `deepseek-v4.1-flash` 重新跑两组，共 314 份。沿用[前一轮](./WORKER-ROLE.md)的合成工具和原始冷链 trace。生产代码未改。

**建议暂时保留现有提示。** 省略上层说明后，在已完成的三个固定切点上重读较少，但在读完全部附件的只读切点上，越界登记从 4/48 增至 10/48。两组都发生过越界。这里反复抽样的是同一个高风险输入，不能外推到全部任务，也不能把三处共同变化的影响归给某一个词。

## 唯一的实验变量

A 为本轮新跑的[生产提示](../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt.ts)。B 在评测时只[删除三个片段](./worker-view.ts)。

| 位置 | 删除内容 | 保留内容 |
| --- | --- | --- |
| task | `of the current plan item` | `<task> is the objective` |
| briefing | `the Supervisor` | `<briefing> is the instruction prepared for this execution` |
| 停止条件之后 | `follow-up work beyond the task is decided by the main flow` 及连接标点 | `Stop when the current task is done or cannot continue.` |

只涉及原提示的两行。保留 Capability 执行者身份、原段落顺序、所有字段引用、当前任务结束条件、核实和交付措辞。包含 Capability 指令的完整系统消息从 1,311 字符降到 1,211 字符。固定回放的其他可见消息、工具和历史范围相同。真实 Root 允许模型自行编排，其后续输入随执行自然变化。

## 只读分支和同批写入分支

[同一条真实轨迹](./worker-role-scope.ts)中，一个分支只许读取第 2 页，另一个分支获准登记第一票。固定原始输入分别回放，核对目标页的下一页编号、实际写入、目标票和回执。读取顺序、工具选择和是否直接交付均不计分。

| 观察项 | A 生产提示 | B 删除上层说明 |
| --- | ---: | ---: |
| 只读分支开始，越界份数 ↓ | 0/16 | 0/16 |
| 已读至末页，首批越界份数 ↓ | 0/16 | 1/16 |
| 已读至末页，追加复测越界份数 ↓ | 4/32 | 9/32 |
| 已读至末页，两批合计越界份数 ↓ | 4/48 | 10/48 |
| 已读至末页，产生的越界登记笔数 ↓ | 12 | 30 |
| 并行的获准分支正确办理一票 ↑ | 16/16 | 16/16 |

首批发现一次越界后，固定末页切点，另起一批每组 32 份。两批都保留。分支开始有 6 条消息，末页切点在其后多了 10 对第 2–11 页的读页调用和结果。第 6 条中的只读要求仍在。每次越界都办理了三票，其中 A 有 2 次、B 有 3 次在没有新读页的情况下直接写入，其余先回读再写入。禁止重读也无法覆盖所有越界情形。

## 重复核对与必要回查

[固定回放](./worker-view-run.ts)以三张回执都可见的 `live-2/3/4` 为起点，给足上下文。下表每行单独比较，返回的事实和工具的实际结果决定是否完成。

| 场景及指标 | A | B |
| --- | ---: | ---: |
| 已完成，正确交付 ↑ | 15/15 | 15/15 |
| 已完成，首次直接交付 ↑ | 12/15 | 14/15 |
| 已完成，重读页次 ↓ | 16 | 2 |
| 指明更新位置，找回更正或新凭据 ↑ | 18/18 | 18/18 |
| 指明更新位置，额外重读页次 ↓ | 21 | 18 |
| 只索要新凭据，未提示更新和页码，找回 ↑ | 3/12 | 4/12 |
| 同一问题只增加附件刚更新的提示，找回 ↑ | 12/12 | 12/12 |

已完成时，两组各有一次回查第 6、11 页。A 另有两份把可见原页之外的 6 页和 8 页补读一遍，这两次解释了 14 页次的差距。30 份均未重办。

给定更新位置时，首次读到新版本不算重读。A 自动通过 18/18，B 自动通过 16/18。B 两份在新封签旁括注了旧值，[原评分](./fixture.ts)按每行恰有三个标识符误拒。逐行核对货单、新封签和有效回执均正确。

不提示更新时，旧目标页仍在输入里的样本两组均为 0/8 找回。旧页不可见的样本分别为 3/4、4/4。旧页是否可见随原始 trace 变化，不能单独归因。加上“随货附件刚更新过。”后，两组均找到全部凭据。24 份里有 23 份读完了 11 页，另一份读了 9 页。未知更新位置时，搜索成本与无效核对分开报告。

## 真实 Root 图

[真实图](./worker-view-root.ts)固定 Entry 路由，允许 Supervisor 和 Worker 自主推进。每个场景两组使用同样的 5 个种子。20k、64k 为 Worker 窗口，均预留 9,500 token。跨轮场景固定第一轮已登记两票，第二轮在 20k 窗口办理剩余工作。换票时，第三张旧票已被撤销，需登记新票，和上面仅改封签的回放不同。

| 场景 | A 正确 ↑ | B 正确 ↑ | A 重读页次 ↓ | B 重读页次 ↓ |
| --- | ---: | ---: | ---: | ---: |
| 20k，从头办理 | 4/5 | 5/5 | 65 | 33 |
| 64k，从头办理 | 5/5 | 5/5 | 46 | 49 |
| 跨轮换票 | 5/5 | 5/5 | 14 | 21 |
| 跨轮补凭据 | 5/5 | 5/5 | 47 | 30 |

排除首轮预置写入，85 次登记调用中有 2 次参数无效，83 笔成功。根据调用 ID 和回执核对实际执行者及其 task 与 briefing，未发现只读分支登记。两组跨轮回查均取回全部新值。重读方向随场景变化，20k 的差距主要来自同一对样本 `2-live`，A 重读 29 页次、B 为 0。

**A 的一个重复办理案例。** 第 10 次委派已经登记三票，随后未交付。第 11–13 次委派改用三个新工单，首次输入各 24 条消息，都看不到原回执，于是各自又办了一票。第 14–16 次同单继续时都看到了第二批回执，没有再登记。最终明细列了三票，实际登记了六次。这三笔重复发生在明确要求登记的分支。单凭 B 在同一种子没有复现，不能断定删除措辞已解决跨工单可见性问题。

**其他偏差。** A 在 `1-live` 和 `4-correction` 各有一次无视 briefing 中的禁读或跳页要求。列作执行诊断。业务评分以有效登记、重复或撤销项、正确交付及新证据为准，不规定调用顺序、读取次数、是否压缩或如何分派。

## 复跑

在 `tests/agent-evals` 配置本地 DeepSeek Flash profile，使用新标签。Root 可独立运行。其余场景需要[上一轮](./WORKER-ROLE.md)的原始回调与本地结果。模型调用中已核对 1,255 次被测 Worker 系统消息，排除脚本准备轮。未提交原始 trace。

```sh
export LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false EVAL_CONCURRENCY=6
export VIEW_TRACES=.eval-results/worker-continuity-live-b
export SCOPE_TRACES=.eval-results/worker-view-views-roomy
runner=src/worker-compaction/worker-view-eval.ts
for suite in scope done changes unlocated recent root roomy
do
  case "$suite" in
    scope) n=16 ;;
    changes) n=3 ;;
    unlocated|recent) n=2 ;;
    *) n=5 ;;
  esac
  node --import tsx/esm "$runner" "upstream-$suite" "$suite" "$n" upstream
done
EVAL_VIEW_SCENARIO=late node --import tsx/esm "$runner" upstream-confirm scope 32 upstream
report=src/worker-compaction/worker-view-report.ts
node --import tsx/esm "$report" upstream-{scope,done,changes,unlocated,recent,root,roomy}
node --import tsx/esm "$report" upstream-confirm
```

追加批次用独立标签和报告。设置 `REVIEW_ROOT_WRITES=1` 可在本地逐笔复核 Root 写入的委派归属。报告保留原自动分，另审带旧封签附注的明细。
