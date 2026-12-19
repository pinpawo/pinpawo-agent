# WorkQueue 独立原型

**设计草案，第一阶段。** 本阶段独立验证队列和三个工具。现有 [Supervisor 双队列](supervisor-dual-queue.md)、Entry、Root、Worker 及对外导出均保持原样。

## 三个工具共用一份清单

[WorkQueue](../../../packages/pet-agent/src/agent/workQueue/queue.ts) 按创建顺序保存工作项。调用方为每份队列分配独立的 `scope`，并提供按工作项 ID 查询执行证据的函数。可以直接调用 `queue.apply(change)` 修改清单，核心模块不依赖 LangChain。

[工具适配器](../../../packages/pet-agent/src/agent/workQueue/tools.ts) 中的 `createWorkQueueTools(queue, delegate)` 按[工具对照实验](../../../tests/agent-evals/src/work-queue.md)的 B 组设计，返回三个 LangChain 工具。

| 返回字段 | 模型可调用的工具 | 队列操作 |
| --- | --- | --- |
| `listWork` | `list_work({})` | 只读。调用 `queue.list()` 返回各项的稳定 ID、状态和最新执行证据 |
| `updatePlan` | `update_plan(change)` | 调用 `queue.apply(change)` 一次提交清单变更，返回更新后的清单。不会派工 |
| `delegateCapability` | `delegate_capability({ item })` | 调用 `queue.dispatch` 按 ID 派工，可附带 `briefing`。返回委派结果，不会自动登记完成 |

模型按需选择工具，调用顺序不限。例如，已知北仓 `q-1`、东仓 `q-2`、南仓 `q-3` 的 ID 时，模型可以直接先办南仓。以下为工具调用示意。

```ts
delegate_capability({ item: 'q-3', briefing: '只办理南仓' });

// 南仓已有交付证据。用户又要求取消北仓、追加西仓。
// 模型可以在同一次修订里登记南仓完成，东仓保持原样。
update_plan({
  complete: ['q-3'],
  remove: ['q-1'],
  add: [{ capability: 'issue', objective: '给西仓签发一张通行证' }],
});
```

### `update_plan` 的增量操作

| 输入 | 队列行为 |
| --- | --- |
| `add` | 追加新工作项。队列分配 ID，移除旧项后也不复用其编号 |
| `update` | 按 ID 修改尚未执行的工作项。已有执行记录时，通过移除和新增保留旧记录的归属 |
| `complete` | 将有交付证据的待办标记为完成。可一次指定多项 |
| `remove` | 将指定待办标为 `superseded`，从清单视图隐藏，快照保留该项 |

一次 `apply` 只修改指定项，新项追加到末尾。按任意顺序派工或勾选完成，已有项的相对顺序都保持不变。相同 ID 的冲突修改、无效引用或缺少证据都会使整个变更失败。一次原子更新仅覆盖这一份队列，不涉及撤销已经发生的外部操作。

队列只记录每项工作的 `objective`。计划的整体目标由调用方管理。用户修改交付要求时，调用方需要依据新目标重新判断哪些待办和已有交付仍然适用。旧回执记录当时实际执行的内容，无法单凭它判断新要求已经满足。

### 委派、证据与恢复

- `select` 按 ID 查找待办，`dispatch` 把选中项的只读快照交给调用方。任何顺序均可，显式重试沿用原 ID。没有指定目标时不会选择队首。委派返回不自动勾选完成。
- 调用方从最新执行事实区分 `none`、`attempted` 和 `delivered`，分别表示未执行、已尝试但没有有效交付、有有效交付。工作项内容、执行事实和完成状态各有归属。队列不会保存第二份回执。交接期间，同一实例会保护目标项，避免其被改写、移除或提前勾选。
- `snapshot()` 导出可序列化的有序清单和作用域。调用方负责以同一份历史的快照和回执恢复队列，维持每份队列只有一个写入者。若旧快照将分配的 ID 已有执行证据，新增会被拒绝。快照不包含在途委派和执行锁。

## 验证与下一阶段

在仓库根目录运行独立的[队列测试](../../../packages/pet-agent/src/agent/workQueue/queue.test.ts)和[工具测试](../../../packages/pet-agent/src/agent/workQueue/tools.test.ts)。

```sh
node --import tsx/esm --test packages/pet-agent/src/agent/workQueue/*.test.ts
```

第二阶段需要评审如何将队列作用域映射到独立工单和可恢复计划，如何从 Root 的执行回执读取证据，以及如何处理模型在同一条消息里发出的多次调用。生产的权限、能力目录、审批和持久化仍由现有业务层负责。
