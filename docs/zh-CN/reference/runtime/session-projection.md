# Session Projection

> **状态：当前中文概览。** 完整协议与类型在英文当前契约中维护。

[English](../../../reference/runtime/session-projection.md)

不要混用以下概念：

- **Checkpoint** 是对话消息和待继续执行的持久权威。
- **Snapshot** 由 Host 根据最新图状态和当前运行信息生成。
- **Timeline** 是 UI 呈现 session 的有序容器。
- **Session projection** 是客户端消费的、与 transport 无关的当前视图；它不是第二份对话存储。

对于 resident Pet，Agent Session 是 host conversation surface 上的客户端
projection/wire adapter。它不是 Pet dispatch port，TUI 也不通过它连接 Studio。边界见
[Resident Pet Host ports](../../../design/agent-runtime/resident-pet-host-ports.md)。

TUI composer 只面向当前 host conversation，不存在 `studio` composer target，
也不发送 Studio dispatch message。Studio Pet 选择与 dispatch 属于独立 control plane。

Host 通过 `graph.stream()` 接收实时写入，通过 `graph.getState()` 读取最新状态。两条路径共用[会话消息投影](../../../../services/host/src/conversation/sessionMessages.ts)，按轮次、lane 和调用 ID 关联回执。Entry 的路由和回执可以展示，内部目标不另作用户消息。

并行委派按分支写回 Root 的记录展示。一项完成、另一项待审批时，实时和重载都保留已完成的调用与审批卡。快照无需重建 Worker 的临时进度或并行分支的到达顺序。单次委派仍在交接时显示。

当前协议为 V5。版本、审批状态、恢复与传输边界见[完整 Session Projection 契约](../../../reference/runtime/session-projection.md)。
