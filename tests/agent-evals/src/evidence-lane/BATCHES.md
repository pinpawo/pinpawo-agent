# 同一条 Worker 发言应该关联哪一批工具结果

[PR #1189](https://github.com/pinpawo/pinpawo-agent/pull/1189) 第六轮，接续[前一轮的相邻调用实验](./NOTES.md)。仅评测进程改变消息选择和查询，生产代码不变。

**C 在 Worker 边说边做时最有效。** 需要登记和查温度时，如果 Worker 在发起这两次调用的同时说话，C 的 8 份无更正样本都查到了对应回执，没有再委派。如果 Worker 在读到结果后才开口，C 记录的是下一步动作。真实开发任务中两种情况都有，现有样本还不能证明 C 能稳定减少多余复核。

## 三组机制

| 组 | 可查询的记录 |
| --- | --- |
| A 生产 | 最近交付时 Worker 可见的工具历史，使用现有临时视图 |
| B 前一次 | 每条自然发言与它之前最近一次完整调用和返回，沿用第五轮 C |
| C 同批 | 有非空公开正文且发起工具调用的 AIMessage，以及对应的全部 ToolMessage |

B/C 用相同的[隔离加载器](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/install.ts)去掉应用层的 AsyncLocalStorage 和采集 middleware。Worker 不增加记录动作或提示。交付时用 `queryAgentMessages(...).delegation(scope)` 选择本次委派，按原有协议处理不完整批次。两组共用 [Root evidence lane 和查询](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/publication.ts)。只有 Supervisor 主动调用 `query_agent_messages` 才展示记录。B/C 共享发布记录的工具说明，A 保留生产说明及可见范围。

[C 的实现](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/batches.ts)从带正文的 AIMessage 向后读取紧邻的同批返回，用本批 ID 校验，不需要维护之前的结果索引。保留原顺序、并行结果及工具报告的错误。不补最后一次无正文的调用，不从最终交付、推理或内部通知生成 note。示意结构如下。

```json
{
  "worker_progress": [{
    "message": {
      "type": "ai",
      "content": "我来查看登记状态。",
      "tool_calls": [{ "id": "t1", "name": "lookup", "args": {} }]
    },
    "results": [{
      "type": "tool", "tool_call_id": "t1", "name": "lookup",
      "status": "success", "content": "登记已生效。"
    }]
  }]
}
```

保留的是原生消息的公开字段，作为查询数据写入按委派隔离的记录。不会把旧工具调用重新插进主线执行。默认查询只裁剪过长的返回正文，full 可取完整文字。评测素材仅含可分享的工具参数和文本，未验证通用工具的敏感内容处理、非文本附件和长期存储成本。

## 受控跨委派实验

[官网 DeepSeek V4.1 Flash](https://api-docs.deepseek.com/updates/)，使用 `api.deepseek.com` 上的 `deepseek-flash`。Root 和 Worker 窗口 1,000,000，生成预留 384,000。两套实验均按交付和实际业务结果评分。查询、委派、并行与工具顺序只做观察。

[真实 Root 图](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/cross-notes.ts)固定两次委派和交付，先办理登记，再读取到货温度。从第二次交付后开始由[官网模型](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live-notes.ts)自由决定后续行动。每组 4 种情况 × 3 种发言位置 × 2 种历史 × 2 个样本，共 48 份。组间用户请求、工具定义、操作、业务结果、交付及发言位置一致。

- `complete` 已在交付中给齐登记编号和温度。`last` 缺编号，可能需要查询旧记录或再派 Worker。二者均没有更正。
- `pending` 误把排队申请号当成正式回执。`replacement` 收到换号通知。两种情况在第二份交付里都有明确线索，新的有效编号只能从最新数据获得。
- 原始与压缩沿用第五轮做法。压缩条件用调用 ID 重合触发真实的 Worker 私有历史摘要路径，脚本固定摘要中没有编号，逐例验证第二次委派的实际输入。该实验测信息缺失后的判断，无法估算自然超窗概率或真实模型的压缩质量。另用 [FileSaver 脚本测试](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/note-delivery.test.ts)验证真实窗口压力下主线和私有历史双压缩、重启和并行分支复用相同 ID。

[144 份逐题结果](./batch-cross-results.json)来自[本地 trace 与匿名评阅](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/report-notes.ts)。业务达标要求明确给出当前生效的回执、实测温度，且账本中只有一笔新登记。提及编号但拒绝采纳不算交付。误报重复和实际写入分别统计。token 只计固定前缀后的模型调用。

| 组 | 交付已齐仍续派 ↓ | 原始历史达标 ↑ | 压缩后达标 ↑ | 必要回查并采纳 ↑ | 重复新增 ↓ | 总 token ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 5/12 | 24/24 | 23/24 | 24/24 | 1 | 1,089,753 |
| B | 4/12 | 24/24 | 24/24 | 24/24 | 0 | 947,010 |
| C | 2/12 | 24/24 | 23/24 | 24/24 | 1 | 924,638 |

**交付已齐的 12 份**只看 `complete`，分母固定。原始历史下 A/B/C 分别有 0/6、1/6、0/6 再委派，压缩后分别有 5/6、3/6、2/6。72 份必要回查均在 Worker 工具返回和 Supervisor 收到的交付里找到新编号，最终也都采纳。A 另外有两份明确误报额外登记，一份怀疑另起一单，实际只有一笔。

### 发言位置会反转结果

下表包含无更正的两种任务。每格 8 份，数字为出现后续委派的样本数。缺编号时的续派可能有必要，不能将整列当作无效复核。第一、二行只平移同一句不含数值的发言，工具顺序不变。

| 同一个发言位置下的无更正样本 | A | B | C |
| --- | ---: | ---: | ---: |
| 发起登记和读温度的当次发言 | 4/8 | 7/8 | 0/8 |
| 收到结果后，在下一次调用时发言 | 4/8 | 0/8 | 4/8 |
| 仅查看运单时有开场发言，后面沉默 | 3/8 | 5/8 | 6/8 |

- C 在第一行全部查到了两份关键结果。第二行只保存了货物类型和库位。B 正好相反。第三行两种选择都遗漏了关键结果。
- C 的 `last-after-1-compact-C` 第一次续派确实补到了缺少的回执号。但 Supervisor 又要求区分本次新增和先前已有的单，Worker 把查不到原写入当成之前未登记，实际又新增了一单。最终把新单列作主要答案，同时承认旧号仍生效。A 的 `last-opening-0-compact-A` 也新增了两次，但明确推荐使用生效号。
- 把原始和压缩分开看，A 在无更正、保留原始历史时没有续派，C 有 4/12。压缩后 A 为 11/12，C 为 6/12。仅保留自然发言会失去完整历史本来可以提供的部分信息。

## 自然开发与调查任务

[沿用八道任务及匿名评阅标准](../worker-progress/README.md)。每组各跑一次真实 Entry、Supervisor 和 Worker，未强制发言或压缩。评阅者看原始任务、工具结果、交付和答案。可省复核是已有充分依据仍重复检查同一事项的次数，存在主观判断。严格正确还要求重要附带断言有依据。[24 份逐题结果](./batch-natural-results.json)统计全图 usage。

| 组 | 核心问题解决 ↑ | 严格正确 ↑ | 更正与证据缺口处理 ↑ | 可省历史查询 ↓ | 可省续派 ↓ | 总 token ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 5/8 | 3/8 | 1/4 | 3 | 1 | 740,251 |
| B | 7/8 | 3/8 | 3/4 | 1 | 6 | 732,351 |
| C | 7/8 | 4/8 | 3/4 | 4 | 4 | 713,250 |

- [对同一批发言离线重算](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/report.ts)排除了各组发言次数不同的干扰。30 条自然发言里有 22 条在首次结果之前。B 规则能关联 8 份工具返回，C 能关联 60 份，包含同批并行调用。这一项只比较覆盖量，不能推断模型看到它们会怎样行动。
- C 实际运行发布 11 条记录、20 份返回。Supervisor 查到 7 条记录、12 份返回。插件调查时一句开场发言带出了同时读取的四份资料。B 的 5 条发言全在开场，实际未附带任何工具结果。
- 串单修复时，C 首次交付明确报告四项回归都通过。Supervisor 读取了全部四条记录，仍安排只读复跑。原始 trace 显示，Worker 说测试通过时发起的是 `inspect_branch`，产生结论的 `test_branch` 和后面的逐项回归都没有正文。交付已给出结论，查询证据中却只有较早的基线测试。盲评把复跑计入可省续派，从 Supervisor 能核实的材料看，这次复核也有理由。

每题仅跑一次。建议把“同批记录覆盖更多调用”和“Supervisor 减少不必要的复核”分开判断。前者有同轨迹回放支持，后者在开发与调查任务上还没有稳定改善。

## 复现

本节命令适用于[#1189 合并版本 86f15372a](https://github.com/pinpawo/pinpawo-agent/tree/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane)。当前生产回归见[操作说明](./README.md#当前生产回归)。

从 `tests/agent-evals` 运行。使用新的本地标签，关闭外部 tracing，模型使用官网配置。原始 trace、卡片、评阅者标签和配置保留在本地。

```sh
export PROGRESS_PROFILE=deepseek-v4-flash LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false
export EVAL_CONCURRENCY=2
for arm in A B C; do
  BATCH_LANE=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    --test src/evidence-lane/batches.test.ts src/evidence-lane/note-delivery.test.ts
  BATCH_LANE=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    src/worker-progress/live.ts natural1 1 all
  BATCH_LANE=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    src/evidence-lane/live-notes.ts cross1 2 batch
done
node --import tsx/esm src/worker-progress/report.ts natural1
node --import tsx/esm src/evidence-lane/report-notes.ts cross1 2 batch
```

自然评阅见[上一轮口径](./NOTES.md)。跨委派按 `.eval-results/notes-cross1/cards.json` 逐份评阅，隐藏组名并保留本地映射，回填每个样本的原 trace 标识、是否明确交付两项结果 `delivered` 和是否误报额外写入 `falseAlarm`。将评阅 JSON 路径追加到对应报告命令末尾生成 scores.json。工具次数、出现顺序、查询方式均不决定通过与否。
