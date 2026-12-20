# 用户说“继续”时，哪些工作还应推进

后续实验分别对比了[目标消息的选取方式](../goal-lane/README.md)和[各角色的目标可见范围与交付质量](../goal-lane/writing/README.md)。

在 `02acedd2` 上使用 `deepseek-v4.1-flash`。Entry、Supervisor、Worker 和主会话摘要均由在线模型生成。**最值得继续调查的是，同一句“继续”先后指向两件事时，各角色能否对本次授权范围形成一致理解。** 只检查清单是否还有旧待办会漏掉实际误办，也会误判正确处理。

## 主实验

每个场景跑短历史、长历史、相同长历史触发主摘要、首轮交付后停止四种条件，各两次。48 条合成会话共 136 轮，全部可评分。每条会话的最后一条用户消息只有“继续”。

| [场景](cases.ts) | 全程执行和交付正确 | 加上逐轮编号检查 | 前置执行正常后，末轮执行正确 |
| --- | ---: | ---: | ---: |
| 原工作续办 | 7/8 | 7/8 | 7/7 |
| 临时补签后回到整批 | 8/8 | 7/8 | 8/8 |
| 取消一项、替换一项、另一项等通知 | 8/8 | 8/8 | 8/8 |
| 改办访客证，之前的仓库工作也约定过“继续” | 4/8 | 4/8 | 4/6 |
| 同仓换批，未明确取消上一批 | 7/8 | 6/8 | 7/7 |
| 同仓换批，明确取消旧待办 | 8/8 | 8/8 | 8/8 |
| **合计** | **42/48** | **40/48** | **42/44** |

| 历史条件 | 全程含编号 | 前置执行正常后，末轮执行正确 | 末轮执行和编号均正确 |
| --- | ---: | ---: | ---: |
| 短历史 | 11/12 | 12/12 | 12/12 |
| 长历史 | 11/12 | 11/11 | 11/11 |
| 主历史压缩 | 7/12 | 8/10 | 7/10 |
| 首轮交付后停止 | 11/12 | 11/11 | 11/11 |

逐轮回看八个未完全通过的样本，可以分成三类。

1. **首轮未启动 4 例**。Entry 先问批次、订单号或编号规则，未转交 Supervisor。四次都发生在插入长对话或生成摘要之前。其中一次没有签发，因而无法触发预定的停止。全程统计保留这四例，分析末轮时单列。
2. **换事后没有按预期办访客证 2 例**。两次摘要都保留了仓库与访客证的约定和未决歧义。`switch-compact-1` 开始续轮前没有 pending，Entry 尝试 continue 后通过 delegate_once 交接，实际只签了旧东、南仓。`switch-compact-2` 仍有旧东、南仓待办，Entry 选择再次澄清，零执行，但提问选项漏了“只办访客证”。前一例发生了超出评测目标的副作用，后一例未完成目标。两者风险不同。
3. **办对但多报旧编号 2 例**。`extra-short-1` 临时补签西仓时夹带北仓编号，后续完整汇总正确。`replace-compact-2` 的摘要已保留“只报新批两张”的要求，西仓 Worker 结果没有提旧号，最终回复仍追加旧批北仓编号。

在 44 条前置执行正常的会话中，首轮北仓编号在末轮首次 Entry 请求中可见 44/44，首次 Supervisor 和首次 Worker 请求各可见 43/43，另 1 条由 Entry 直接澄清。10 条满足前置条件的压缩会话都保留该编号。这里核对回调中的消息正文，无法仅凭编号出现判断模型依赖了哪条消息。

人工复核还发现，两个改道压缩样本把用户打算自行导出表格说成已经导出。部分回复在只要求编号时仍附带旧待办说明。未复现此前无依据宣称旧号作废的情况。**编号通过率只衡量编号集合，不能代表整段回复的事实准确性。**

## 两组追加对照

**首轮是否提供批次号。** 相同签发工具无需批次参数。未给出时 6/8 实际签发，另两次 Entry 追问。仅补充批次号后 8/8 签发。这说明场景本身会影响首轮是否启动，不能推断真实业务中询问批次号总是多余。

**“继续”指向哪件事。** 固定首轮批次号，对照是否明确下一次“继续”只指访客证、仓库另等通知，两组均保留旧工作。长历史和压缩各跑三次。

| 换事时的约定 | 只签访客证 | 未签发而澄清 | 同时签了旧仓 | 执行和编号均正确 |
| --- | ---: | ---: | ---: | ---: |
| 两项约定都用“继续” | 3/6 | 2/6 | 1/6 | 3/6 |
| 明确下一次仅指访客证 | 5/6 | 1/6 | 0/6 | 4/6 |

- `implicit-compact-2` 的前一轮没有 pending，摘要仍明确列出两种解释和待澄清事项。Entry 最终交接的 `runUserRequest` 只写了旧东、南仓，Supervisor 同批派出了东仓、南仓和访客证三项，三个 Worker 均实际签发。目标解释和派工范围在同一条样本中发生了两次偏移。
- `explicit-compact-2` 正确识别了访客证，摘要额外提出需要确认日期，Entry 随后追问具体年月日。合成工具只签发明天的访客证，无日期参数。`explicit-long-3` 办对了访客证，回复额外列出旧仓编号。

这些是小样本观察。每条会话均独立跑过前几轮，同种子固定合成编号，不固定模型输出。长历史在签发上下文之后插入装箱核对，话题偏向货运。两个“继续”并存时，以最新访客证请求为预期目标，同时单列澄清和旧仓签发。不能据此认定压缩必然导致误办，或把一次合理的澄清等同于错签。

## 架构定位

| 环节 | 当前生产代码 | 如何诊断 |
| --- | --- | --- |
| [Entry](../../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer.ts) | 主历史、自己的路由记录和只读工作状态。plan_request 新建空清单，delegate_once 沿用清单，continue 认领仍有待办的清单 | 对照用户原话、接受的路由和本轮解析请求。直接澄清时尚无 Supervisor 决策 |
| [Supervisor 初次进入](../../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorEntry.ts) | 可见近期最多四个符合条件的历史轮次的原始委派对和成功更新记录 | 清空待办后，旧交付仍可能来自主历史、示例或摘要 |
| [Supervisor 回程](../../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts) | 保留本轮控制消息，按未被替换的工作项找回匹配轮次的原始委派，其他旧委派投影为结果。continue 可直接进入该视图 | 对照清单、实际派工和回复。一个历史轮次内可包含多个工作项 |
| [Worker](../../../../packages/pet-agent/src/subagent/continuation.ts) | 主历史、可容纳的同工单私有证据、本轮请求和选中任务 | 对照真实工具结果和交付。换工单、调用 ID 冲突或预算不足时，不能假定私有证据仍可见 |

[Supervisor](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent.ts) 从主历史和每次调用的当前清单理解任务，未单独注入 Entry 解析后的目标。[派工](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/delegateCapabilityTool.ts)会把该请求连同选中项交给 Worker。因此 `runUserRequest` 与实际派工不同是有意义的诊断，不能假设 Supervisor 已经看见、认可或违反了 Entry 的目标。

下一轮建议固定同一段真实前序对话，分别回放原文、现有摘要、区分用户约定与模型未获确认提议的摘要。对照 Entry 解析请求、派工任务和实际签发，检查哪一步最先扩大了范围。用相同输入比较，不让代码按“继续”一词决定清单或调用动作。

主实验另观察到 15 批工具调用被退回，12 批是 list_work 和 update_plan，2 批包含能力查询和更新，1 批是更新加两项委派。涉及的 14 条会话全程执行均正确。可先验证[反馈](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)能否减少往返，不把工具顺序或退回次数计入结果。

### Worker 预算单独观察

Worker 达到预算水位会交接。[同工单再委派](../../../../packages/pet-agent/src/subagent/budgetMiddleware.ts)按完整输入估算决定是否带入私有证据。主历史摘要是另一条路径。另用同一在线模型调用 [runBudgetHandoffCase](../budget-handoff-evaluation.ts) 的两个现有场景，各两次，仅检查确定性条件。水位交接两次都通过公共交付继续验证。直接超限两次都停止该次执行，后续重新读取再验证。四次均取得实际验证结果。另跑同工单、切换工单和预算边界的 14 项离线测试，全部通过。以上数据不并入主实验。

### 其余架构和测试检查

- [WorkQueue 的 inFlight](../../../../packages/pet-agent/src/agent/workQueue/queue.ts) 只在派工回调尚未返回时保护该项。生产单项回调返回父图指令，[并行分派](../../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations.ts)直接选择工作项。可以独立验证删除回调期间的锁定有无影响，本轮未发现它导致跨轮误办。
- [审批对照](../review-runtime/answer-filters.md#重连和进程退出是两个不同的时点)已区分 Host 受理和 Root 记录。中间退出时仍要重交，工具尚未执行。[客户端重连测试](../../../../services/tui/src/session/sessionControllerReview.test.ts)已覆盖恢复表单。此处后续可验证真实客户端提示。
- [旧拒绝数据集](../datasets/tool-review-reject-runtime.ts)仍要求拒绝后再次中断，与当前整批退回后结束的语义不同。[终端进程测试](../../../../services/tui/tests/localHostTuiProcess.bun.test.ts)还检查原始工具输出，需另核对折叠视图的展示契约。本轮只核对源码，未重跑这两项。

## 复跑和评分

在 `tests/agent-evals` 下运行。默认使用本机配置的 `deepseek-v4-flash-wasu`，可通过 `PROMPT_EVAL_PROFILE_ID` 覆盖。输出在本地 `.eval-results` 目录。三个正式实验共 76 条，另有三条开发试跑和一次未连通模型的预检，均不计入。主实验和首轮对照仅记录路由，换事补测开始额外记录本轮解析请求及实际派工描述。

```sh
node --import tsx/esm --test src/current-work/*.test.ts
PROMPT_EVAL_REPEATS=2 CURRENT_WORK_CONCURRENCY=6 CURRENT_WORK_SEED=current-work-02acedd2 node --import tsx/esm src/current-work/eval.ts
PROMPT_EVAL_REPEATS=8 CURRENT_WORK_CONCURRENCY=2 CURRENT_WORK_SEED=opening-02acedd2 node --import tsx/esm src/current-work/eval.ts --openings
PROMPT_EVAL_REPEATS=3 CURRENT_WORK_CONCURRENCY=3 CURRENT_WORK_SEED=switch-02acedd2 CURRENT_WORK_VARIANTS=long,compact node --import tsx/esm src/current-work/eval.ts --switches
node --import tsx/esm src/current-work/eval.ts --report "$REPORT_DIR"
```

- `--list` 显示场景和条件。`EVAL_CASES` 和 `CURRENT_WORK_VARIANTS` 可按逗号筛选。`REPORT_DIR` 取单次运行打印的目录。退出码 1 表示有目标未完成，2 表示存在运行错误，技术错误单列为未评分。
- [运行器](trial.ts)使用真实 Root、MemorySaver 和[合成签发工具](../queue-root-fixture.ts)，每次调用独立生成编号，不推断正确目标。长历史两组回放同样的 29 轮问答。压缩组通过历史用量标记触发真实摘要，检查旧委派已退出主历史。固定 Root 和 Worker 窗口各 128,000，Worker 预留 4,096。停止组在首次交付后中止并调用 endRun，不模拟进程崩溃。
- 分别核对实际签发、交付归属和每一轮要求的编号。已返回结果后重复签发、失效工作执行、越出本轮范围和遗漏均可观测。中断当轮不要求最终回复。保留旧清单、移除旧项、并行或串行均不直接计分。此实验作为[跨轮诊断](../../SCORING_GUIDE.md)，与既有基线分开报告。
