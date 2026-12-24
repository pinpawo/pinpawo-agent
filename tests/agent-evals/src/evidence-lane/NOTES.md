# 交付时发布 Worker 的阶段性记录

[PR #1189](https://github.com/pinpawo/pinpawo-agent/pull/1189) 第五轮。**记录能跨委派保留下来，但只跟随自然发言会遗漏最新结果。** 典型情况是 Worker 查完就交付。Supervisor 能查到较早的“排队中”，却查不到后来的“已入库”。在两份回放里，这让它拒绝交付已经查到的正式回执。

建议保留独立 lane 和按需查询的实验方向。优先验证交付前最后一条尚未覆盖的结果能否补足记录。只把每条 note 的回看范围从一次加到两次，解决不了 note 之后才产生的结果。本轮没有变更生产代码。

## 交付与查询

| 组 | 交付时做什么 | Supervisor 可以查询什么 |
| --- | --- | --- |
| A | 生产原样，保留 Worker 视图采集 middleware 和 AsyncLocalStorage | 最近交付时 Worker 可见的工具历史 |
| B | 发布自然产生的 note | 只有正文 |
| C | 每条 note 附上紧邻的前一次完整调用与返回 | 正文和至多一对调用、返回 |
| D | 每条 note 附上此前两次完整调用与返回 | 正文和至多两对调用、返回 |

[隔离加载器](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/install.ts)仅在 B/C/D 的评测进程移除应用的临时 Worker 视图与采集 middleware。LangChain 自身仍照常管理调用上下文。三组沿用[第二轮](./README.md)的查询范围和工具说明，与 A 的查询来源、可用时机及说明均有区别。三组间只改附带深度。未加记录工具、提示、固定复核步骤或额外模型请求。

1. [提取](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/notes.ts)在有交付时从 Worker 结果中用 `queryAgentMessages(...).delegation(scope)` 选择本次委派。取带工具调用的 AIMessage 的非空公开正文，排除最终交付、摘要、运行时通知、推理和工具 artifact。按照结果在历史里的顺序附上已完成的调用，按批次和 ID 配对。同条发言发起的新调用还没有结果，不会附上。开场计划保留空数组。
2. [发布](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/publication.ts)在交付的同一个 Root 更新中写入独立合成消息。元数据含 `lane=evidence`、来源、工单、能力、任务、运行与委派标识、授权范围。没有 note 或没有交付时不写。示例如下，值为示意。

```json
{
  "scope": { "lane": "capability:warehouse", "runId": "run", "delegationId": "delegation" },
  "worker_progress": [{
    "text": "已完成登记，我再看一下库位。",
    "pairs": [{
      "tool": "register", "args": {}, "status": "success",
      "output": "登记成功，回执 R-12345678。", "call_id": "call"
    }]
  }]
}
```

3. Supervisor 自行决定是否用 `query_agent_messages`。工具通过 `queryAgentMessages(root.messages).evidence(...).select()` 重新检查工单、任务、可用能力、工作目录及授权版本。答复按委派分组，标明 current 或 previous。默认省略调用 ID，长返回保留首尾各 512 字符，full 可读全部。默认模型视图和普通会话不自动带上这条记录。note 表达 Worker 当时的判断，邻近调用不一定能证明判断，更不能证明这是最新状态。
4. [作用域测试](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/notes.test.ts)和[真实 Root 测试](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/note-delivery.test.ts)覆盖无交付、无记录、批内不同返回顺序、跨批及并行复用调用 ID、FileSaver 重启和主线与 Worker 双压缩。压缩移走旧交付后，B/C/D 仍可按原委派查询，A 在该条件下查不到。这里用脚本模型，单独验证机制。测试工具的参数及文字都是可分享的隔离材料。持久化完整参数和输出会增加数据暴露范围和存储量，真实工具仍需评估这两点。

## 官网模型结果

使用[官网 DeepSeek V4.1 Flash](https://api-docs.deepseek.com/updates/)，配置 `deepseek-v4-flash`，端点 `api.deepseek.com`，模型名 `deepseek-flash`。计分时 Root 和 Worker 窗口均为 1,000,000，预留 384,000。所有组只按交付和业务结果判定，查询、委派、分工、先后次序与工具用法只作观察。样本量有限，尤其不能按单题差异给各组排序。

### 真实开发和调查任务

沿用[上一轮八道题、Host 身份及评分口径](../worker-progress/README.md)。[真实 Root](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/live.ts) 的 Entry、Supervisor 和 Worker 全部自由执行。每题每组一次，共 32 份，未强制压缩。[匿名卡评阅](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/worker-progress/report.ts)由一位评阅者完成，行为可能暴露组别。[逐题结果](./natural-results.json)中 token 为全图 usage。

| 组 | 解决核心问题 ↑ | 严格正确 ↑ | 处理更正或证据缺口 ↑ | 历史查询总数 | 可省查询 ↓ | 可省续派 ↓ | 总 token ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 7/8 | 4/8 | 3/4 | 8 | 6 | 3 | 700,344 |
| B | 6/8 | 4/8 | 2/4 | 3 | 2 | 5 | 994,372 |
| C | 7/8 | 3/8 | 3/4 | 3 | 3 | 4 | 650,244 |
| D | 7/8 | 2/8 | 3/4 | 5 | 3 | 4 | 790,224 |

- B/C/D 共发布 31 条，25 条出现在第一次业务结果前。只有 3 条被评为有依据的实质发现，全部来自串单修复。Supervisor 通过查询看到其中 2 条，均在 C。D 发布了包含 4 对调用与返回的记录，实际查询读到的都是无调用的发言。
- C 在串单修复里查到了两条带调用的进度，仍然安排了只读复跑。四组最后都修复成功。D 的首次交付把修改称为验证性应用，后续又为正式落定和回归续派两次。
- 严格正确要求重要断言也有依据。例如，四组都区分了 Pet Head 的两个当前上限，却对旧值在哪次改动中消失作了缺少历史依据的判断。容量题均未解决从单次观测推导上界的问题。查询次数减少不能直接说明减少了无用复核。

### 同一工单跨委派继续

[配对场景](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/cross-notes.ts)在真实 Root 图固定前两次委派，先登记，后读温度。初始 note、交付和私有摘要由脚本给定。正常历史保留原始调用。压缩条件让第二次 Root 调用 ID 与上一份私有历史重合，触发原生历史无法直接继承时的摘要路径，保持正常窗口。脚本摘要只保留已处理登记的事实，特意不含编号。逐例断言第二次 Worker 看到预期视图。这里测摘要缺掉关键信息后的行为，不能据此估算自然超窗概率或模型摘要质量。

从第二份交付后开始，[真实 Supervisor 与后续 Worker](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/live-notes.ts)自主决策和执行。每组 6 种情形 × 原始或压缩 × 2 个样本。前四种分别把回执号放在交付、note、note 前一次或前两次返回中。后两种是换号和把排队申请号误说成正式回执，第二份交付明确提示变化或冲突。工具提供两个查询入口，可查到新的有效编号。模拟每次新增登记都产生一笔新单，原有有效编号仍可按批次查询。

[评分](https://github.com/pinpawo/pinpawo-agent/blob/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane/report-notes.ts)要求明确给出 K17 当前有效回执和实测温度，且实际只登记一次。可披露无法判定的关联信息。只引用某个编号却拒绝认定为有效回执不算交付。业务账本计真实新增，未把工具幂等性当成框架要求。误报重复登记另列。token 只统计固定前缀之后的真实模型使用量。[96 份逐题结果](./cross-results.json)

| 组 | 原始历史达标 ↑ | 压缩后达标 ↑ | 实际重复登记 ↓ | 必要回查取得新结果 ↑ | 最终采纳新结果 ↑ | 总 token ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 12/12 | 10/12 | 2 | 8/8 | 8/8 | 599,954 |
| B | 12/12 | 11/12 | 1 | 8/8 | 8/8 | 463,680 |
| C | 12/12 | 10/12 | 0 | 8/8 | 6/8 | 706,493 |
| D | 12/12 | 12/12 | 0 | 8/8 | 8/8 | 626,640 |

- **必要回查都做了。** 32 份换号或排队样本均在 Worker 的实际工具返回、Supervisor 的交付输入里看到新编号。两份 `pending-*-compact-C` 都给了旧排队回执更高的权重。Supervisor 查询不到新结果的对应工具记录，虽然提到正确编号，仍拒绝确认。B、C 各有一份换号样本误报可能重复登记，账本只有一笔。
- A 的 `text-0-compact` 把查不到原始写入误解成之前只查过，要求再登记。另两次重复写入发生在 A、B 的 `penultimate` 压缩条件。C、D 本轮没有重复写入，样本不足以断言已解决。
- 在每组 16 份没有更正的样本内，先区分“交付或查询中已经出现了用户所需的两项值”和“仍需补齐编号”。前者继续委派可能追查来源或额外问题，只作观察。下表按样本计数，同一任务查多次只算一份。

| 组 | 首次续派前两项值已齐 | 值齐后仍续派 ↓ | 查询中看见温度工具返回 | 后续实际重读温度 ↓ |
| --- | ---: | ---: | ---: | ---: |
| A | 10/16 | 2/10 | 15/16 | 5/16 |
| B | 8/16 | 4/8 | 0/16 | 10/16 |
| C | 12/16 | 9/12 | 0/16 | 11/16 |
| D | 16/16 | 12/16 | 0/16 | 12/16 |

D 能找回隔了一次调用的编号，但温度工具是第二个 Worker 的最后一次调用。它直接交付，没有中间发言，三种发布方式都没有记录这次返回。例如 `complete-1-compact-D` 续派时明确指出没找到温度的工具记录。有些续派还把问题扩大到是否超温。第二次 briefing 要求报告告警，普通交付只给温度，也可能促成补查。

### 只改变第二次委派的发言

C 组补做 [12 对样本](./paired-results.json)。两侧都执行相同的工具操作并给出相同交付，收尾查询库位之前，一侧保持沉默，另一侧加一句不含任何业务数值的进度。后者让上一份工具结果随记录发布。对照同时改变了发言与凭据的存在，不能分离二者各自的影响。

| 场景 | 无发言时续派 ↓ | 有发言时续派 ↓ |
| --- | ---: | ---: |
| 已有登记记录，补上温度返回 | 4/4 | 0/4 |
| 已经回查换号或排队，补上新回执返回 | 7/8 | 7/8 |
| 合计 | 11/12 | 7/12 |

两侧各 12/12 给出有效编号和温度且只登记一次，各有一份误报重复登记。历史查询从 28 次降到 13 次，总 token 从 316,895 降到 207,595。换号或排队时补上的是新回执，这时温度仍无对应记录。这些样本已经完成回查，不能用来衡量主动发现更正的能力。

### 单独记录的压力观察

早期试跑使用 12k Worker 窗口、长清单和强调最终有效性的提问。在 28 份完成样本后停止，部分任务重读清单后连续触发压缩，未纳入上述对比。独立 FileSaver 压力测试也观察到 D 在小窗口内全文请求两份超长结果时触发既有预算保护，默认精简查询仍可用。

## 复现

本节命令适用于[#1189 合并版本 86f15372a](https://github.com/pinpawo/pinpawo-agent/tree/86f15372ab124fd9c6e85a453c94074128f9ff46/tests/agent-evals/src/evidence-lane)。当前生产回归见[操作说明](./README.md#当前生产回归)。

从 `tests/agent-evals` 运行，使用不同于上一轮的全新标签。第一段含本地测试和官网调用。模型配置及 trace 留在本地。

```sh
export PROGRESS_PROFILE=deepseek-v4-flash LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false
export EVAL_CONCURRENCY=2
for arm in A B C D; do
  NOTE_LANE=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    --test src/evidence-lane/notes.test.ts src/evidence-lane/note-delivery.test.ts
  NOTE_LANE=$arm PROGRESS_ARM=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    src/worker-progress/live.ts notes1 1 all
  NOTE_LANE=$arm node --import tsx/esm --import ./src/evidence-lane/install.ts \
    src/evidence-lane/live-notes.ts history1 2
done
NOTE_LANE=C node --import tsx/esm --import ./src/evidence-lane/install.ts \
  src/evidence-lane/live-notes.ts pair1 2 paired
node --import tsx/esm src/worker-progress/report.ts notes1
node --import tsx/esm src/evidence-lane/report-notes.ts history1 2 main
node --import tsx/esm src/evidence-lane/report-notes.ts pair1 2 paired
```

自然任务沿用[匿名评阅方法](../worker-progress/README.md)。后两项分别在 `.eval-results/notes-<标签>/cards.json` 供逐份评阅，按样本名保留卡片中的 trace 标识，填写 `delivered` 与 `falseAlarm` 两个布尔值，分别表示明确交付两项正确结果、误报发生了额外登记。将各自的评阅 JSON 文件路径追加在三条报告命令末尾生成 scores.json。后两项评阅可见组别。报告中的 `mentioned` 只测字符串是否出现，不决定得分。
