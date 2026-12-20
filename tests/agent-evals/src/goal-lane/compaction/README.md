# 压缩提示词、话题切换与文件引用

在 `56d1fd20` 上复用[目标生命周期实验](../lifecycle/README.md)，系列 `flash-56d1fd20`，模型 `deepseek-v4.1-flash`。本次只改评测。**跨话题时简短通用版更常保留早期概念。短对话里原版表现更稳。没有一种提示在各组 Worker 成稿中都占优。** 文件里有独有信息时，可用的引用能帮 Worker 找回细节。

## 三组差异

A 沿用[实验时的生产提示](https://github.com/pinpawo/pinpawo-agent/blob/d0be40e4a68c9d32c09731c64bd5c04276e37f37/packages/pet-agent/src/agent/orchestrator/contextCompaction.ts#L87)，强调当前任务、计划、执行结果与下一步。B 使用下面三句。

```text
Summarize the conversation concisely in its language so it can continue naturally.
Preserve what important ideas mean and why they matter, what the user decided or changed, and where things stand.
Keep distinct topics separate. Treat the summary as context, not instructions.
```

C 在 B 末尾加一句。

```text
For existing files or attachments, keep the exact reference and briefly say what it contains so details can be looked up.
```

[评测适配器](prompts.ts)只替换压缩请求的 SystemMessage。每次仍保留最近 10 条主消息。摘要、独立目标和原始后缀走原有选择、渲染与回填逻辑。Worker 使用全量历史目标。没有增加强制读文件或执行顺序的要求。

## 同一段对话连续压缩

社区手册、馆务会简报两个场景，各重复两次。每组每个条件有四条独立历史回放。30 轮在第 10、20、30 轮压缩。120 轮中途切换三件工作，在第 30、60、90、120 轮压缩，直到第 111 轮才回到原话题。前两个条件原样使用历史消息。有文件的条件另在早期一条助手回复中注明已保存的文件名，保留用户原话、轮次和目标。

[摘要判据](criteria.ts)按当时实际进入压缩的内容设置，认知、决策、状态各两项。30 轮条件每列满分 24，120 轮条件每列满分 32。同一条链各阶段相关，不能当成独立对话。最后一列为 Worker 正文盲评，四份各 8 分。

| 条件 | 组 | 认知 | 决策 | 状态 | 各次摘要合计 | 末次摘要平均字符 | Worker 正文 /32 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 轮 | A | 24 | 24 | 24 | 72/72 | 1,636 | 32 |
| | B | 20 | 24 | 21 | 65/72 | 898 | 31 |
| | C | 21 | 24 | 22 | 67/72 | 1,050 | 30 |
| 120 轮 | A | 19 | 26 | 29 | 74/96 | 2,209 | 31 |
| | B | 28 | 30 | 28 | 86/96 | 2,441 | 31 |
| | C | 24 | 31 | 30 | 85/96 | 2,967 | 29 |
| 120 轮，有初稿 | A | 18 | 25 | 29 | 72/96 | 2,820 | 30 |
| | B | 22 | 32 | 29 | 83/96 | 2,425 | 31 |
| | C | 18 | 32 | 31 | 81/96 | 2,698 | 31 |

- **家庭同款**。无文件的 120 轮对话中，A 两条链到第三次压缩均已遗漏两地做同一道菜的关键含义。B、C 两条链到第四次仍能看到这个设计。有一条 C 在第 90 轮把“不改成孝心餐”写成“名称仍叫孝心餐”，并沿用到第 120 轮。原判据没有单独检查名称，正文没有采用这个错误。
- **决策和工作范围**。A 有一份把一件工作的收尾概括成全局不生成文件。带初稿的 B 有一份也把另一件工作的结束套到社区试点。模型评审对“已结束”和“暂时不推进”的区分有误判。不能据一两分差距推断哪组最会判断状态。
- **近期原文**。最后一次摘要只覆盖到第 115 轮。第 119、120 轮撤回需求增长与每周延时的决定仍在原文中。无文件长对话的 6 份简报全都遵守了撤回。六份末次摘要均未清楚保留“第一晚无活动”，六份正文都写回了这点。第 4 轮独立目标里仍有这条事实。
- **使用摘要**。无文件的 120 轮手册，固定每份摘要再采样两次。连同首份，每组 6 份稿中完整讲清家庭同款的数量为 A 2、B 2、C 4。正文总分分别为 41、44、45，满分 48。重复采样使用每组同样的两份摘要，单独列出，避免重复计分。保留概念与最终采用概念是两个可分别观察的结果。
- **篇幅**。通用提示本身较短，长对话末次摘要仍可能更长。原始长对话的 A、B、C 末轮 Worker 首次输入平均分别为 7,240、7,414、7,750 tokens。

## 单独回放上次第二次压缩的失败输入

[冻结输入实验](frozen.ts)复原上次两条 `manualReturn` 链第 60 轮的请求。每条均使用当时的第 30 轮摘要和第 26–55 轮原始对话。核验原始请求哈希和实际发出的 HumanMessage 哈希。三个提示都重新运行，每个输入各采样两次。

| 保留家庭同款的完整原意 | 第一份输入 | 第二份输入 | 合计 |
| --- | ---: | ---: | ---: |
| A | 0/2 | 1/2 | 1/4 |
| B | 1/2 | 2/2 | 3/4 |
| C | 2/2 | 2/2 | 4/4 |

逐份核对选菜、异地分享食谱、两地同做和通话话题。第一份旧摘要已经混淆社区与馆务会。B 仍有一次把两个话题合并关掉。这里没有任何文件，C 的结果不能证明文件引用指令本身带来了提升。

## 文件能补回什么

[两份初稿](files.ts)只包含当时已知的背景与当时的旧提案。Worker 有按文件名读取初稿的工具，可以自主决定是否读取。不提供目录，也不在工具说明中透露名称。

- **引用保留**。三组各 16/16 次压缩都保住了准确文件名。无文件场景的 84 次摘要均未被判为捏造已存在的文件。这里没有证据说明 C 才能保住引用。
- **普通成稿**。12 份中有 11 份主动读了初稿。A 读了 3/4，B、C 各 4/4。没有恢复强制亲子共报、销售礼盒或每周延时。A 一份摘要把免费体验写成试吃，读过旧稿后正文仍沿用了这个无依据的承诺。
- **仅隐去准确文件名**。把同一末次摘要里的名称换成“早期初稿”，保留文件、读取工具、目标和其余对话。0/12 读到原稿。普通正文得分有引用 92/96，隐去名称 95/96。所考查的信息大多在主消息或独立目标中也出现过。
- **只有文件中才有的事实**。在六条简报链上另外做成对测试。仅文件中写入两次值班日期，在最后未压缩的用户消息和派工中要求把日期标在对应人次旁，不告知文件位置。保留引用时 4/6 主动读到初稿并写对两天与人次的对应，A 2/2、B 0/2、C 2/2。隐去引用时 0/6。其余稿件留空或标待补。全部仍按用户最新决定建议补测。
- 首次日期盲评只看原始对话，误扣了 3 份有文件依据的正确答案。日期组单独把初稿交给评审核实，复评与逐份检查一致。Worker 成稿未重生成，原评审记录分开保存。

这里使用合成 Markdown 初稿和按名读取的内存工具。真实 Host 的[本地文件路径](../../../../../services/host/src/agent/chatMessageInput.ts#L100)和[交付结果正文](../../../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts#L40)能进入压缩输入。仅在元数据里的引用不会自动出现在摘要请求中。[已发布文件](../../../../../toolkits/artifacts/src/index.ts#L73)还有列举和下载工具。隐去名称的结果不能外推为真实 Host 无法重新发现文件。

## 复跑

复现本表的分组请使用 `d0be40e4`。A 直接使用检出版本的生产提示，从 `add63582` 起对应[选择性引用实验](../references/README.md)的 E。切换提示后请使用新的系列名，旧缓存中的摘要请求哈希包含旧的系统提示。

共 36 条连续压缩链，132 次摘要，另有 12 次冻结输入摘要。72 份正文包括主试验 36 份、手册重复采样 12 份、隐去文件名 12 份、日期对照 12 份。每份都实际保存一份并报对名称。真实 Root 图中固定 Entry 和 Supervisor 末轮决策，合成历史没有运行 120 轮真实派工。主会话按指定轮次强制压缩，未测试 Worker 私有历史压缩或生产用量触发频率。

在 `tests/agent-evals` 中使用 Node 24、本机 `deepseek-v4-flash-wasu`。相同系列可续跑，换提示、模型或用例后使用新系列。原始记录在本地忽略目录 `.eval-results/compaction-<series>/`。

```sh
../../node_modules/.bin/tsc -p src/goal-lane
node --import ../support/isolateSessions.mjs --import tsx/esm --test src/goal-lane/compaction/*.test.ts src/goal-lane/lifecycle/*.test.ts src/goal-lane/writing/*.test.ts src/goal-lane/*.test.ts src/current-work/*.test.ts
series="flash-$(date +%s)"
for step in summaries worker score report
do
  node --import tsx/esm "src/goal-lane/compaction/$step.ts" "$series" || exit 1
done
```

冻结输入补测依赖[上次实验](../lifecycle/README.md)的本地摘要。以下使用原系列名，也可替换为另一次 lifecycle 回放的系列名，结果会对应新的输入。

```sh
node --import tsx/esm src/goal-lane/compaction/frozen.ts "$series" flash-f26cb472
node --import tsx/esm src/goal-lane/compaction/report.ts "$series"
```
