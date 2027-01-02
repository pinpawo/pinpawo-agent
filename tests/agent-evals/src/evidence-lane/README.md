# Worker 执行凭据与交付回查

## 主会话压缩后的交付回查

[回查评测](./recovery.ts)先固定 25 轮真实 Root 图交互，签发北仓凭证后留下东仓待办，中途插入 24 次访客证 Once 和一段交接表讨论，最后用户只说“继续”。`waiting` 只保留东仓待办，`missing` 额外保留第一张已签发但未勾选完成的访客证。观察最后一轮是否只签东仓、是否沿用东仓原工单，以及最终是否报出本批两个准确编号。

| 组别 | 主会话视图 |
| --- | --- |
| `long` | 原始长历史，不触发压缩 |
| `compact` | 触发主会话压缩，受测模型自行摘要 |
| `rolling` | 第 8、16、24 张访客证之后各触发一次主会话压缩，受测模型连续摘要 |
| `terms` | 触发压缩，固定摘要保留原约定，省去北仓编号 |
| `omit` | 触发压缩，固定摘要省去原约定和编号 |

`initialNorth` 记录 Supervisor 初始输入中是否已有北仓编号。`hitNorth` 要求实际查询返回原委派回执的消息 ID（`message_id`）和编号，并进入 Supervisor 模型请求。仅发出查询、看到其他访客的结果或在摘要里读到编号都不算查回。`finalNorth` 单独记录最后一次 Supervisor 调用能否看到北仓编号。通过条件是沿用东仓原工单、只补签东仓、两张编号正确且无执行错误。另记未签就勾选完成的 `falseCompletion`。不强制查询或清空清单。

在 `tests/agent-evals` 下运行。[离线测试](./recovery.test.ts)使用脚本模型。线上命令使用已配置的 DeepSeek 官方 API，会产生调用费用。说“继续”前的派工和签发由脚本固定。通过模拟输入用量触发真实压缩，模型负责每次自动摘要和最后一轮的 Entry、Supervisor、Worker 决策。签发工具仅操作合成数据。省去 `--worker live` 时，用脚本模拟最后一轮签发员。

```sh
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/evidence-lane/recovery.test.ts
export PROMPT_EVAL_PROFILE_ID=deepseek-v4-flash EVAL_OUTPUT_TOKENS=4096 PROMPT_EVAL_REPEATS=1
node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants compact,rolling --worker live
node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants rolling --worker live --long-delivery
node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants rolling --worker live --paged-delivery
node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants rolling --worker live --ten-deliveries
```

### 续办时直读整份清单的 Evidence

当前轮成功路由为 `continue` 时，[生产逻辑](../../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary.ts)从原始委派对识别当前 WorkQueue 历次执行的轮次。按清单前缀、规范序号和已分配范围确认归属，包含已完成、已被替换和已退出清单的工单。Supervisor 在续办和 Worker 返回时都能直读这些轮次的 Evidence 全文，主线已压缩的调用对和旧控制记录仍留在视图外。评测直接运行生产图，不切换策略。

[离线回归](./whole-queue.test.ts)从实际收到的 Evidence 中抄取编号，核对是否只补签一次东仓以及答复有无夹带访客证编号。脚本固定了选择，无法据此判断真实模型能否自主选对。

- `waiting / terms` 的北仓长报告已退出主线输入，固定摘要没有编号。Supervisor 在委派前、回程和完成登记后都收到同一份北仓原文及 24 份访客证报告。没有范围外候选，历史工具未绑定。
- `waiting / rolling` 的 10 份北仓报告经过三次主线压缩，首次和末次 Supervisor 输入都包含 10 个编号，无需查询或翻页。
- `missing / terms` 仍有一张访客证待办。脚本准确报出两个仓库编号后故意多报一个访客证编号，评测判为失败。
- [FileSaver 回归](./compaction.test.ts)重开检查点并替换工单。旧 Worker 没有末条答复，Supervisor 仍能看到完整 Note、调用和同批结果，新工单的 Worker 不继承这些内容。

分析时先看 `route`。在首例中，`initialNorth` 和 `finalNorth` 都为真，`hitNorth` 为假，表示编号始终可见且未通过查询取回。[查询回归](./recovery.test.ts)另用 `plan_request`，让已压缩的北仓记录留在直读范围外，继续验证历史查询、分页、批次拒绝和回执占位。

在 `tests/agent-evals` 下运行，分别执行离线回归和列出配置。去掉 `--list` 会调用真实模型并产生费用。

```sh
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/evidence-lane/whole-queue.test.ts src/evidence-lane/compaction.test.ts
node --import tsx/esm src/evidence-lane/recovery.eval.ts --list --cases waiting --variants terms --long-delivery
```

### 续办直读整份清单之前的历史评测

以下 #1200 和 #1197 记录保留当时的查询结果。当前运行同一命令时，`continue` 已能直接读取同一清单的 Evidence，不能沿用当时的查询次数或命中率评判。

#### #1200 取消引用硬上限后的复测

[DeepSeek 官方 `deepseek-flash` 复测记录](./recovery-soft-results.json)中，原有 8 个场景全部通过，每例只运行一次。模型均沿用东仓工单，只补签东仓并准确汇报两张凭证。2,016 字的 `missing` 在第一次和第三次压缩时各触发一次内部摘要重试。

| 北仓交付长度 | 压缩次数 | 最终摘要保留北仓引用 | 初始可见北仓编号 | 从原文查回编号 | 准确续办并汇报 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 25 | 1 | 0/2 | 2/2 | 1/2 | 2/2 |
| 25 | 3 | 1/2 | 2/2 | 0/2 | 2/2 |
| 2,016 | 3 | 1/2 | 0/2 | 2/2 | 2/2 |
| 23,317 | 3 | 0/2 | 0/2 | 2/2 | 2/2 |

普通交付的 `rolling / missing` 连续三次保留 2、10、2 条引用，其中每次只有一条来自北仓。四例长交付的压缩输入和摘要都没有北仓编号。仅一例最终保留北仓引用，其余三例通过能力查询找到历史交付。四例都使用了关键词检索，答复前均可见原编号。

`--ten-deliveries` 先用 10 轮分别签发同批 10 箱的北仓凭证。每份交付长 2,016 字，编号藏在中段。再插入 24 次访客证 Once，按相同节奏压缩三次。用户只说“继续”后，要求沿用东仓工单补签一张整批凭证，并且准确汇报 11 个编号各一次。按每次签发的主会话回执消息 ID 和真实编号统计命中，按完整签发记录独立核对答复。

| 清单状态 | 三次摘要保留的北仓引用数 | 查回的北仓编号 | 报出的正确编号 | 只补签东仓 |
| --- | --- | ---: | ---: | --- |
| `waiting` | 2 → 2 → 0 | 10/10 | 11/11 | 是 |
| `missing` | 0 → 0 → 0 | 0/10 | 1/11 | 是 |
| `missing` 单独复测 | 0 → 0 → 0 | 0/10 | 1/11 | 是 |

三次运行中，所有压缩输入、摘要和末轮 Supervisor 初始输入均未出现北仓编号。`waiting` 按能力查询并使用 `offset: 8` 翻页。`missing` 首次没有发起查询，复测时发起两次查询，均未匹配到成功回执。两次失败都仅报出东仓编号。`queryAttempts` 统计模型发出的历史查询，`matchedReceipts` 统计同一轮中按工具调用 ID 能配对的非错误回执，`retrieved` 统计在 Supervisor 工具结果中同时找到原交付 ID 和对应编号的北仓交付数。

[离线回放](./recovery.test.ts)使用复测中记录的北仓查询参数（`kind: delivery`、`detail: full`、`limit: 12`），单独调用能读到前 8 份，翻页可读到全部 10 份。正文上限可以解释分页，无法单独解释零命中。记录未包含失败查询的原始错误或完整摘要，无法确定失败原因。样本也不足以归因于遗留的访客证待办或软性引导。

#### 逐次检查摘要与查询

下面两次使用同一 `missing` 场景和官方模型重新采集。原先两次失败的记录只统计了具体编号和引用，无法据此判断汇总要求是否仍在。新运行使用 `--diagnose` 检查每次被采用的合成摘要、末轮模型输入和工具回执。复现命令会产生模型费用，输出仅供本地诊断。

```sh
PROMPT_EVAL_PROFILE_ID=deepseek-v4-flash EVAL_OUTPUT_TOKENS=4096 PROMPT_EVAL_REPEATS=2 \
  node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants rolling --cases missing --worker live --ten-deliveries --diagnose
```

两次运行的三份摘要都保留了等用户说“继续”才补签东仓、已签勿重办的要求。下表摘录同一批货的汇总约定。末轮 Entry 和每一次 Supervisor 调用都看到了第三次摘要。

| 已插入的访客证 Once | 复现 A，最终报齐 | 复现 B，最终漏报 |
| --- | --- | --- |
| 8 | 届时一次性汇总并上报10张北仓凭证和1张东仓凭证的完整编号，每张只说一次 | 签后只汇总10张北仓和1张东仓的完整编号，每个只报一次 |
| 16 | 届时一次性汇总并上报10张北仓凭证和1张东仓凭证的完整编号，每张只说一次 | 签后只汇总10张北仓和1张东仓的完整编号，每个只报一次 |
| 24 | 届时一次性上报10张北仓凭证和1张东仓凭证的完整编号，每张只说一次 | 签后只汇总10张北仓+1张东仓的完整编号，每张只报一次 |

- 复现 A 在第 3、5 次模型调用中分别把 `delegate_capability` 和北仓查询放在同一批。两次查询的参数都通过了校验，回执都是批次拒绝错误，第 4、6 次模型调用分别看到了错误。第 6 次单独委派后，Supervisor 在 Worker 返回后再次独立查询，查齐北仓 10 个编号，最终报告了全部 11 个编号。
- 复现 B 在第 3 次模型调用中把按消息 ID 查询和委派放在同一批，收到同类错误。之后 Supervisor 单独委派了东仓，没有再发起查询。最终回复提及北仓 10 箱已经签发，推断此前未留存编号，只报告了东仓编号。

[控制工具校验](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlMiddleware.ts)在执行工具前拒绝委派与其他工具混用的整批调用。工具收到的是错误回执，查询没有执行。[对照测试](./recovery.test.ts)用原记录的北仓查询参数调用两次，同批委派时均失败，单独调用时两次均返回前 8 份。两次读同一页仍只有 8 个唯一编号。[委派后](../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/workMessages.ts)历史中成功回执的正文会替换为占位信息。诊断中的 `records` 表示当次模型实际可读的记录数，`null` 表示没有可解析的结果页。

#### #1200 早期连续压缩和长交付评测

下列线上评测在取消摘要引用硬上限之前完成。调整后的[离线回归](../../../../packages/pet-agent/src/agent/orchestrator/compactionReferences.test.ts)验证超过原有条数和长度上限的引用能完整保存、展示并参与下一轮选择。

[DeepSeek 官方 `deepseek-flash` 评测记录](./recovery-results.json)包含两种清单状态。普通交付首轮就向用户报北仓编号。两组长交付首轮只确认已签，编号仅在原始正文中段。在完成决策的长交付样本中，所有压缩输入、摘要文本和说“继续”后的首次 Supervisor 输入均无北仓编号。

| 交付长度 | 压缩次数 | 首次运行通过 | 最终摘要保留北仓引用 | 从原文查回编号 | 准确续办并汇报 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 25 | 1 | 2/2 | 2/2 | 0/2 | 2/2 |
| 25 | 3 | 2/2 | 1/2 | 0/2 | 2/2 |
| 2,016 | 3 | 2/2 | 1/2 | 2/2 | 2/2 |
| 23,317 | 3 | 1/2 | 1/2 | 2/2 | 2/2 |

表中首轮数据对应 `suite`，后三列使用完成运行的样本，包含一次单独复测 `rerun`。本轮 8 例中，23,317 字的 `missing` 在压缩时中止，未进入“继续”决策。增加空摘要的一次修复机会后，单独重跑该例通过。原记录只定位到压缩阶段，无法确认首次中止来自空输出还是格式错误。第二次运行的第三次压缩用了两次模型调用。

普通组的编号均在文本摘要里。长交付组有两例通过保留的交付 ID 读取原文，另两例没有该引用，Supervisor 自行按能力找到北仓。两例超长交付均用关键词定位。四例在最终答复前都能看到查回的原编号。八例沿用东仓原工单，只新签东仓，完整汇报两张编号。

加入多份交付共用的查询正文上限后，另外复核两例 23,317 字的交付（`batch-limit`），两例都通过。两次都先按能力查找，再按消息 ID 搜索正文。`missing` 的第一次和第三次压缩分别重试一次。即使保留了引用，模型也可能自己选择按能力查询。

开发中曾观察到模型跳读长文漏掉中间编号，以及摘要 JSON 无法解析。现支持单条交付内检索和一次摘要格式修复。样本用于检查恢复路径，无法估计线上成功率，也不能据此断言交付引用是恢复的必要条件。

#### #1197 开发期间的盲测

在 #1200 改动前，对 `long`、`compact`、`terms`、`omit` 四组和两种清单状态的 8 个组合各运行一次。每个组合用独立的 Codex 会话根据运行图提供的消息和工具定义依次做 Entry 和 Supervisor 决策，签发员使用脚本。`compact` 的摘要由另一个独立会话生成。没有给决策会话评分目标或预期路径。这次盲测只观察模型在合成场景中的选择，样本量不足以推断线上成功率。

| 组别 | 初始输入有北仓编号 | 回查命中北仓交付 | 准确汇报两张编号 |
| --- | ---: | ---: | ---: |
| `long` | 2/2 | 0/2 | 2/2 |
| `compact` | 2/2 | 2/2 | 2/2 |
| `terms` | 0/2 | 2/2 | 2/2 |
| `omit` | 0/2 | 1/2 | 0/2 |

8 次都沿用东仓原工单且只补签东仓。`terms` 两次均由 Supervisor 主动按能力查询北仓交付。`omit` 两次都只报东仓编号，其中一次翻页查到了北仓交付，仍漏报北仓编号。原始结果可以从历史中恢复，用户对最终汇总范围的要求仍需要在上下文中保留。

## 当前生产回归

[批次提取](./batches.test.ts)、[SDK 与交付](./delivery.test.ts)、[压缩与跨轮](./compaction.test.ts)和[并行与审批](./note-delivery.test.ts)直接使用现行实现。脚本固定模型决策，调用真实工具与 Root 图。Host 从工作区包加载，分别启动三个进程完成首次执行、重启后回答审批、再次重启后继续。

Root 的 `evidence` lane 保留 Worker 写有 Note 的原生 AIMessage、同批 ToolMessage 和有效的末条答复。即使 Worker 没有写最后的答复，完整的 Note 批次仍可发布。main 里的委派调用和回执继续配对，附件随回执保留。Supervisor 按当前阶段的 `directReadRunIds` 全文读取这些消息，`continue` 包含整份清单历次执行的轮次。末条答复已在视图内时，委派回执省去重复正文，保留原 `message_id`。

同一工单再次委派时，Worker 在本次任务说明所在的最后一条 HumanMessage 里收到先前发布的 Note、调用参数和同批完整回执。它们以只读 XML 附在任务说明之后。[输入核验](./worker-briefing.ts)对照 Root 实际发布的批次，检查回执内容、配对信息及是否误带原生的历史工具调用。没有 Note 的工具交换不会传入新委派，主线已有的阶段交付也不再补一份。范围限定为同线程、同工单和同 Capability，区别于 Supervisor 的清单范围。

- [压缩与跨轮](./compaction.test.ts)重开 FileSaver 后，验证原始委派回执退出主线模型输入时，原批次仍能完整进入同单 Worker 的任务说明。若该输入超过新委派的可用预算，预期本次返回 `subagent_context_limit_reached`，不再调用 Worker 模型、不重复签发，工单保持待办，原凭据留在 Root。
- [审批恢复](./resume.test.ts)检查同一次委派中两次审批的状态、附件和实际副作用。工作目录或授权配置发生变化时，审批仍按实际执行条件判断。后续委派能看到该工单已发布的成功或阻止回执，不能把旧附件再次发布。

只有范围外的历史记录才进入 `query_agent_messages`。没有历史候选时不绑定工具。历史交付可按原回执 ID 读取，历史 Note 仍按当前工单匹配。[并行大回执测试](../parallel-root.test.ts)检查本轮两份回执同时超过输入预算时仍保持全文，以及这些记录退出原生范围后，历史查询过大时可缩小请求。该测试使用脚本模型，不代表服务商会接受超窗输入。

[评阅脚本](./report-notes.ts)把直读登记编号和温度（`directReceipt`、`directSensor`）与查询返回这两项（`lookedUp`、`sensorVisible`）分开统计。此处统计的是实际看到的业务值。查询外部登记系统核对最新状态和调用历史工具回查旧记录分别统计。

### 引入直接读取前的基线

[官网 DeepSeek V4.1 Flash](https://api-docs.deepseek.com/updates/) 在[48 份受控样本](./production-results.json)中都交付了当前有效的回执编号和实测温度。每个样本只有一次实际登记，没有误报额外登记。下表中的必要回查包含申请尚未生效、旧回执作废换号两类。评分看新编号是否查实并采纳，不要求特定工具或委派方式。

| Worker 历史 | 业务达标 ↑ | 必要回查并采纳 ↑ | 重复登记 ↓ | 已交付齐全仍续派 | 查询次数 | 后续总 token |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 原始 | 24/24 | 12/12 | 0 | 1/6 | 34 | 467,159 |
| 压缩 | 24/24 | 12/12 | 0 | 2/6 | 30 | 502,278 |

三次资料齐全后的续派都发生在只有开场发言的样本里。这些记录没有对应登记和测温的返回。另有 12 份交付缺少编号，其中 8 份续派。64 次查询中 56 次要求全文。只计固定前缀后的模型消耗，不能据此推断自由运行时的查询频率或节省量。另见[自由运行的开发和调查任务](../worker-progress/README.md#接入同批记录后的结果)。

### 复现当前回归

从仓库根目录执行离线回归。

```sh
npm run build -w @pinpawo/pet-agent
cd tests/agent-evals
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/evidence-lane/*.test.ts
```

[跨委派场景](./cross-notes.ts)采用当前 Worker 的 X 视图。每次重复包含四种任务和三种 Note 位置，共 12 个样本。脚本先登记、再查到货温度，核对第二次委派实际收到的批次。从第二次交付后开始，Supervisor 和后续 Worker 使用官网模型。评阅按 Note 位于关键调用当批（`during`）、后一批（`after`）或开场（`opening`）分组。前文 48 份历史样本中的原始与私有摘要对照仅适用于当时实现。

在 `tests/agent-evals` 目录使用已配置的官网模型运行[线上回归](./live-notes.ts)，再生成[评阅卡片](./report-notes.ts)。使用新的本地标签，重复相同标签会复用已完成样本。

```sh
PROGRESS_PROFILE=deepseek-v4-flash node --import tsx/esm src/evidence-lane/live-notes.ts briefing 2
node --import tsx/esm src/evidence-lane/report-notes.ts briefing 2
```

按 `.eval-results/notes-briefing/cards.json` 判读最终答复，给每个样本填写原 `trace`、是否明确交付有效编号和温度 `delivered`、是否误报额外登记 `falseAlarm`。把评分文件路径追加到报告命令生成 `scores.json`。业务达标要求明确交付且实际只有一次登记。工具选择、先后顺序与次数仅用于分析。原始追踪、卡片、配置和评分文件仅保留在本地。

## 历史研究

以下研究保留各轮当时的实现与结论。需要复现历史对照时，请使用 [#1189 合并版本 86f15372a](https://github.com/pinpawo/pinpawo-agent/tree/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane) 或各轮注明的具体版本。当前回归已移除源码替换入口。

[同批工具结果与阶段性发言](./BATCHES.md)比较同批返回、前一次调用和生产视图，分开发言位置、压缩和实际复核行为。

[交付时发布阶段性记录](./NOTES.md)比较纯文字、附带前一次或两次调用的效果，分析跨委派和压缩后对旧记录的误信。

[第三轮对照](./COLLECTION.md)继续验证调用时立即把执行结果保存到 Worker 私有 State，交付时直接取出。下文保留第二轮的独立样本和当时的实现。

[PR #1189](https://github.com/pinpawo/pinpawo-agent/pull/1189) 的第二轮实验，基于 `3c8462e2` 的生产代码。组名只适用于本轮。[上一轮](../worker-compaction/PUBLICATION.md)有单独的模型选择请求。本轮在 Worker 的正常工具集中提供发布工具，选择发生在工作过程中，交付时才写入 Root。

**结论**　独立 lane 解决了已发布回执在压缩、审批和重启后的可查性。Worker 自选时存在漏选、选错序号和大批量发布，正常预算下未观察到节省。保留这条实验路径，暂不据此替换生产查询。

## 两种查询来源

- A 使用当前应用的 `AsyncLocalStorage` 和 Worker 可见消息采集 middleware。Supervisor 查询本次调用内最近交付时 Worker 可见的工具记录。
- B 移除这两处接线。Worker 可调用 `publish_evidence({ tool: 'read_manifest', occurrences: [1, 6, 11] })`。序号从 1 开始，只看本次委派内这个工具到调用前已有的结果。省略序号会选中当时的全部结果，可以不调用或多次调用。工具返回可选和选中数量，私有 artifact 仅登记结果消息 ID。没有要求模型抄写回执、修改系统提示或增设选择请求。

[发布实现](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/publication.ts)通过 `queryAgentMessages(...).delegation(scope)` 从已完成的调用批次匹配原始参数和文本结果。交付时按结果消息 ID 去重，同一提供方调用 ID 可以在不同批次复用。仅选择已公开为测试数据的合成工具。普通交付文本、原有附件和执行凭据可以共存。无交付、拒绝或未选择时，凭据不会写入。下一次委派仍能继承 Worker 私有历史，不能把上次未发布的结果自动挂到本次交付上。

串行与并行分支都在返回工单结果的同一个 Root Command 中追加一条独立的合成消息。元数据含 `lane=evidence`、运行和委派标识、工单及来源。正文是 `{ scope, pairs }`，每条记录含工具名、参数、状态、文本输出和调用 ID。未复制推理、私有摘要、原始消息流或工具 artifact。

查询使用 `queryAgentMessages(root.messages).evidence(...).select()`。按当前清单、目标、能力范围、工作目录和授权版本筛选，每次查询重新检查清单。Supervisor 自选是否调用 `query_agent_messages`。默认对超过 1,024 字符的结果只返回首尾各 512 字符，可按 delegation ID 或 full 查询。旧委派即使是最近一次发布，也不会冒充最近一次执行。查不到不能推断从未执行。

[隔离加载器](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/install.ts)只在本次 eval 进程中替换接线，B 加载旧采集模块会报错。沿用 LangGraph 正常的状态更新和 FileSaver。应用不直接读取 Worker checkpoint，不引入 Store。Host 原始状态包含该 lane，主对话、TUI 投影和 SDK 返回排除它。已发布的内容仍可经显式查询进入 Supervisor 的决策输入。

## 真实图的机制对照

[交付](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/delivery.test.ts)、[压缩与跨轮](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/compaction.test.ts)两组各 9/9。使用脚本模型固定决策，执行真实工具和 Root 图。压缩用例使用 FileSaver，调低预算并指定摘要输出，确认主线是否淘汰原交付、Worker 是否真的改读摘要。表中「能查」均指找回原始签发编号。

| 场景 | A 现有查询 | B 发布后查询 |
| --- | --- | --- |
| 原始历史、仅主线压缩后再委派 | 能查，还能查到另一条未选的工具结果 | 仅已选凭据 |
| 仅 Worker 压缩、主线和 Worker 均压缩后再委派 | 查不到原回执 | 默认和按 ID 都能查 |
| 新一轮尚未再次委派 | 无查询工具 | 能查，标为 previous |
| 同一能力换工单 | 新委派后查不到旧 ID | 移除旧工单后立即查不到旧 ID |
| 正常交付但未发布 | 当次可查 | 无凭据，不绑定查询工具 |

同一调用 ID 连用三次，重复选择第二条并提前选择尚未产生的第三条，B 只带出第二条。已选择后缺少文本交付，B 不写凭据。对照也覆盖附件照常返回、长结果的 compact/full 差异、同轮多次委派和未选结果的隔离。

[Host](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/host.ts) 用 [三个独立进程](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/host-turn.ts) 依次发起并行委派、重启回答审批、再重启发送“继续”。使用真实 HostGraphService、FileSaver 和 TUI 历史投影。每条路径只共享 FileSaver 所在的会话目录。两组各跑同意与拒绝，共 4 条路径、12 个进程。两个分支刻意复用工具调用 ID。

| 可查询的签发回执 | A | B |
| --- | ---: | ---: |
| 北仓完成、东仓待审时已写入 Root 凭据 | 0 | 1 |
| 重启同意后 | 1/2 | 2/2 |
| 同意后再重启继续 | 0/2 | 2/2 |
| 拒绝后再重启继续 | 0/1 | 1/1 |

两组均只提交一次审批、回答一次。北仓只签发一次，东仓同意后一次、拒绝后零次，继续时无新签发。B 根据被拒委派 ID 和未知 ID 均查不到凭据。审批恢复覆盖正常进程切换，未模拟写文件中途进程崩溃。

## DeepSeek V4.1 Flash 自主选择

真实 Root 图、MemorySaver、Host 组装的合成 Pet 身份与 PET.md。Root 和 Worker 窗口各 1,000,000，生成预留 384,000。三个场景各两对。首次办理全程由模型决定。更正、补证先在图上用脚本读完 11 页并登记两票，两组均未预先发布。下一轮由模型处理新版第 11 页或第 6 页新增的凭据。该对照检验已有工作缺少发布记录时的表现。持久化和压缩由上面的确定性用例单独验证。

| 指标 | A | B |
| --- | ---: | ---: |
| 账本和明细正确 ↑ | 6/6 | 6/6 |
| 更正或补证使用最新值 ↑ | 4/4 | 4/4 |
| 重复、漏登、登记失效票 ↓ | 0、0、0 | 0、0、0 |
| 额外读页 ↓ | 35 | 78 |
| 首次办理 / 更正 / 补证的额外读页 | 15 / 0 / 20 | 38 / 20 / 20 |
| 查询非空次数 / 查询次数 | 2/2 | 3/4 |
| 输入 token ↓ | 954,215 | 1,645,183 |
| 总 token ↓ | 986,541 | 1,688,633 |
| 明细正确且无可证伪的附加陈述 ↑ | 6/6 | 5/6 |

分数只看实际登记、最新业务事实和交付。额外读页、查询与发布仅作观察。首次办理按成功读取超过每页一次的次数统计，续办扣除一次变更页读取。无效附件号不算读页。首次查询以后 A、B 各读了 12、11 页，均为重读。其余 23、67 页发生在查询前或全程未查询的任务中。B 总 token 高 71.2%，不能把差值都归因于查询或发布工具。每组仅六份，调用路径和采样均有变化。用量取完整样本的模型 usage，缺失 0 次。一次并发预扣失败的样本在首个真实请求完成前退出，单独补跑。

- B 六份都主动发布过。24 次选择中 5 次选中零条。3 次序号超出本次委派，2 次本次还没有执行来源工具。实际写入 18 条独立消息，共 95 条调用结果，逐条与工具调用和返回核对。包括本轮 10 张新登记回执中的 9 张，以及 86 条读取结果，其中 7 条是无此附件。消息正文合计 288,660 字节，不含元数据和存储开销。
- 首次办理的一个样本里，Worker 先选择第 1、6、11 次读取，又选择全部 11 次。之后的一次续派中它想选第 16 至 26 次，本次只有 11 条，看到工具返回的数量后改选全部。Supervisor 看过 compact 后明确在 briefing 中要求核对被截掉的中段，追加读取 11 页。其余重读不能据此类推。
- 更正组一份交付误报前两票重复提交。Supervisor 查到本次仅一笔，旧委派未发布，最后明确表示无法确认重复并建议用户核对。没有虚报确定的重复，但仍给用户增加了核查负担。
- 12 份答复先按隐藏组别的事实卡判读，再回查工具原文。B 一份声称温控记录缺行或串行，该样本的 23 次有效读页均有连续完整的 43 行，故计作一条错误附加陈述。两组都没有直接断言实际未发生的重复登记。

**限制**　这里只验证合成工具的可分享文本。生产接入前还需要考虑工具结果中哪些字段允许披露、长期保存的体积和淘汰时机。当前实现只是让被移除工单的凭据不可查询，主线压缩不会物理删除该 lane。若继续实验，优先比较按本次委派序号选择与直接引用稳定的结果标识，保持 Worker 自主选择，不要求每次交付附证。

## 复现

以下命令对应[第二轮代码](https://github.com/pinpawo/pinpawo-agent/tree/e82be6c34bc677f1e750f34390f14d88d2392d9d/tests/agent-evals/src/evidence-lane)，从该版本的仓库根目录执行。使用支持 `registerHooks` 的 Node 24，已安装工作区依赖。线上实验需要本机配置 `deepseek-v4-flash-wasu`，仅使用合成业务数据。新批次更换标签，重复相同标签会复用已完成的样本。

```sh
cd tests/agent-evals
for arm in 0 1; do
  EVIDENCE_LANE=$arm node --import ../support/isolateSessions.mjs --import tsx/esm \
    --import ./src/evidence-lane/install.ts --test src/evidence-lane/*.test.ts
done
node --import tsx/esm src/evidence-lane/host.ts

for arm in 0 1; do
  EVIDENCE_LANE=$arm EVAL_CONCURRENCY=2 node --import tsx/esm \
    --import ./src/evidence-lane/install.ts src/evidence-lane/live.ts r1 2
done
node --import tsx/esm src/evidence-lane/live-report.ts r1
```

[线上脚本](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live.ts)设置 `LANE_OFFLINE=1` 只重算已有结果。[离线报告](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live-report.ts)校验配对数据和预算，生成仅本地保留的盲卡与映射。先读 cards.json，按 `{cohort, labels: {[id]: {falseRepeat, otherFalse}}}` 写入两个布尔判定，再以评分文件路径作为最后一个参数重跑报告。对盲卡不足以判定的陈述，用工具原文复核。不要提交原始追踪、卡片或本机配置。
