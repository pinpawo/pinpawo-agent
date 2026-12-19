# WorkQueue 独立原型

**设计草案，第一阶段。** 本阶段验证队列和两个工具能否独立工作。现有 [Supervisor 双队列](supervisor-dual-queue.md)、Entry、Root、Worker 及对外导出均保持原样。

## 一份清单，两种操作

[WorkQueue](../../../packages/pet-agent/src/agent/workQueue/queue.ts) 保存工作项及其顺序。调用方为每份队列分配独立的 `scope`，并提供按工作项 ID 查询执行证据的函数。队列没有游标，也不会自行派工。

[工具适配器](../../../packages/pet-agent/src/agent/workQueue/tools.ts) 绑定调用方传入的一份队列和一个委派函数。模型使用 `manage_work` 查看或修改清单，使用 `delegate_capability` 按 ID 派工。下面的示例假设原队列依次有北仓 `q-1`、东仓 `q-2`、南仓 `q-3`。

```ts
// 取消北仓，把南仓移到东仓前，追加西仓。没有重新提交东仓和南仓。
manage_work({
  remove: ['q-1'],
  move: { id: 'q-3', before: 'q-2' },
  add: [{ capability: 'issue', objective: '给西仓签发一张通行证' }],
});

// 当前顺序为 q-3、q-2、q-4。仍按原 ID 指定南仓。
delegate_capability({ item: 'q-3', briefing: '只办理南仓' });

// 确认已交付后，单独登记完成。其余项目不变。
manage_work({ complete: ['q-3'] });
```

### 增量操作

| 输入 | 队列行为 |
| --- | --- |
| `{}` | 返回当前清单，包含稳定 ID、状态和本次查询得到的执行证据 |
| `add` | 追加新工作项。队列分配 ID，移除旧项后也不复用其编号 |
| `update` | 按 ID 修改尚未执行的工作项。已有执行记录时，通过移除和新增保留旧记录的归属 |
| `complete` | 将有交付证据的待办标记为完成。可一次指定多项 |
| `remove` | 将指定待办标为 `superseded`，从清单视图隐藏，快照保留该项 |
| `move` | 将一项待办移到指定项之前，省略 `before` 时移到现有清单末尾 |

一次 `apply` 先处理已有项的修改、完成和移除，再移动，最后追加。相同 ID 的冲突修改、无效引用或缺少证据都会使整个变更失败。一次原子更新仅覆盖这一份队列，不涉及撤销已经发生的外部操作。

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
