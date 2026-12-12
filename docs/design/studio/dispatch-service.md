# Dispatch、Studio Event 与审批恢复

**同一次 Agent 运行，为什么能看到三个 dispatchId？** 假设工作需要两次审批：第一段 D1 等待 I1，用户答复后 D2 等待 I2，再答复后 D3 完成。Host 在同一个 Session 的同一个线程上恢复两次，Agent 的 `runId` 始终是 R1。D2、D3 分别记录谁接续了哪一段，不是把原工作重做两次。

> 设计草稿，按实现核对。下文使用进程内字段。基线 `2a8b2e05` 的 Studio 回执和事件仍用 `invocationId`，Resident 已用 `dispatchId`。[#1156](https://github.com/pinpawo/pinpawo-agent/pull/1156) 统一进程内名称，不改旧 HTTP 字段。[#1157](https://github.com/pinpawo/pinpawo-agent/pull/1157) 为审批类型的 Dispatch 保留执行回执。旧 Host 不提供这项证据；不能把缺字段当成审批成功或可以重试。

## 一、谁做决定，谁发通知

**Studio → Host → Pet Agent**。Studio 通过 Resident 适配器管理 Dispatch 的归属、生命周期和审批回执。Studio 和原生 TUI 共用同一个 Pet 执行槽。Host Session 读取当前暂停、校验答复，调用 Pet Agent 启动或恢复运行。Pet Agent 只处理原生输入和决定，无需识别派发来源。

普通派发进队列。审批答复与普通输入共用 `POST /dispatch`，但不进普通队列。定向打断仍是可信内部操作。Studio Event 只通知，不回放执行。

```mermaid
flowchart LR
    subgraph S["Studio"]
        W["直接提交给 Pet"] --> D["Dispatch"]
        C["Channel 派发"] --> D
    end
    D -->|输入或显式审批答复| H["Host Session"]
    T["原生 TUI"] -->|输入或显式审批答复| H
    H -->|启动或恢复| P["Pet Agent"]
    P -->|当前暂停或执行结果| H
    H -->|原生执行结果| D
```

- **Channel 用户消息**先写入 Channel。在线 Pet Head 订阅本 Channel 的新消息，可忽略、直接回复或派发。Channel 插件核对成员，复用或预留该 Pet 的 Session。没有既有绑定时，Head 路径用 `idle-only`；有绑定时，按该绑定派发。不是每条消息都会产生 Dispatch。
- **定时和触发任务**通过 Channel 的 `inputs.run` 进入相同的派发路径。来源是自动化记录，不一定有原始用户消息；不要人为补一个 `sourceMessageId`。
- **直接提交给 Pet 的普通 HTTP 输入**仅接受 `petId`、`request` 和可选的 `metadata`、`idempotencyKey`。不能指定 Session、scope、origin、附件或 delivery。这次 Studio 派发在执行时使用活动 Session，没有 Channel 范围。审批恢复后，回复出现在该 Session 的时间线中，不发送到 Channel。`metadata` 只在 Studio 回执回显。
- **审批答复**也走 `POST /dispatch`，显式指定 `kind: "review"` 和目标 Session。普通消息和附件、metadata 不能替代结构化决定。确认原运行属于 Studio 派发后，Studio 的 Resident 适配器为这次恢复创建新的 Dispatch。

## 二、用哪个 ID 关联

下表的字母只用于读图，不是新的协议字段。客户端不需要构造一条包含所有 ID 的请求。

| 层 | 字段 | 用途和变化时机 |
|---|---|---|
| Channel | `channelId`、`petId` | 前者确定共享空间，后者识别 Pet 实例。Channel 派发的 `scope = { namespace: 'channel', id: channelId }` 是可信业务范围，不是消息 ID。 |
| 消息来源 | `origin.id`、`sourceMessageId` | Head 派发时，Channel 类型的 origin 指原始公开消息 M0。Dispatch 在执行前保存原消息 ID，恢复时用于关联原消息和审批提醒。并非所有 Studio Event 都透出它。 |
| Session | `sessionId` → `threadId` | 客户端按 `petId + sessionId` 找 Session S。Host 在 S 自己的线程 T 上读取原生状态。切换 TUI 当前会话不改变显式寻址的 S。 |
| Dispatch | `dispatchId`、`resumesDispatchId` | 前者标记一段派发；后者只在接续时指向**留下当前暂停点**的那段。例：D3 指 D2，D2 指 D1。不是始终回指 D1，也不是按时间找上一条事件。 |
| Studio Event | `eventId`、`source`、`topic` | 一次发布一个事件 ID，多订阅者看到相同 ID。一次派发产生多个事件。来源和主题用于路由，不是权限、队列位置或可重放游标。 |
| Host / Agent Session | `requestId` | Q1 是普通派发开始执行时 Host 生成的请求号。Q2、Q3 是答复者分别提供的新请求号，用于对应回执与运行事件。`session.snapshot.result` 也有自己的请求号。 |
| 原生暂停 | `interruptId` | I1 是 Host Session 当前的暂停点。答复要精确命中它。若之后出现 I2，旧决定不能沿用。 |
| 审批内容 | `interactionId`、`selectedOptionId` | 一次暂停可以有多个问题。逐项对齐 `payload.interactions`，选择本项 `options[].id`，按需带 `input`。内部 `reviewId` 是问题的内部表示，不是第二个暂停 ID。 |
| Agent | `runId` | R1 属于 Agent 状态。执行新输入时生成；原生审批恢复不重置。事件名 `run.started` 不意味着生成了新的 Agent `runId`。 |
| Supervisor | `workItemId`、`delegationId` | 一个是计划或独立工作项，另一个是一次具体委托。同一项可以再次委托。两者都不负责审批寻址或 Channel 消息去重。 |
| 交付 | `message.messageId` → `externalRef`、Channel `messageId` | Agent 公开回复 M1 的 ID 用作外部引用。Channel 新建消息 C1，另分配自己的 ID。没有独立回复 ID 时适配器可以回退到 `requestId`，不能因此混用两种语义。 |

**只在明确的协议边界换名。** [HTTP 插件](../../../plugins/studio-http/src/studioHttpPlugin.ts)将直接派发回执、Studio 和 Resident 的 `dispatch.*` 事件中的 D 序列化为 `invocationId`，接续关系为 `resumesInvocationId`。Scheduler、Trigger 的 HTTP 回执及 Scheduler 事件的嵌套回执保留 `receipt.invocationId`。`GET /dispatch/queues` 与 Studio 快照中审批执行回执的 `dispatchId` 仍用进程内名称。不要全局替换字段：[AgentInvocationRequest.invocationId](../../../packages/agent-contracts/src/invocation.ts) 属于另一种调用。PinPawo 已无贯穿这套流程的业务 `taskId`；框架内部的同名字段不参与映射。

依据：[Session 注册表](../../../services/host/src/session/tuiSessionRegistry.ts)、[图输入](../../../services/host/src/agent/agentGraphService.ts)、[运行状态](../../../packages/pet-agent/src/agent/orchestrator/state.ts)、[委托执行](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWorkTool.ts)、[审批类型](../../../packages/agent-contracts/src/interaction.ts)。

## 三、普通派发：接收、执行、送达是三件事

```mermaid
sequenceDiagram
    participant S as Studio
    participant D as Studio Dispatch
    participant H as Host Session
    participant P as Pet Agent
    S->>D: 提交普通输入 D1，可带可信目标和范围
    D-->>S: 已排队，返回 D1 的接收回执
    D->>H: 检查目标是否可以执行
    H-->>D: 可以执行
    D->>H: 发起请求 Q1
    H->>D: 执行前提供实际运行 R1
    D->>D: 将 R1 归入 D1
    H->>P: 启动 R1
    P-->>H: 完成并回复 M1
    H-->>D: 公开回复 M1 和完成结果
    D-->>S: dispatch.message 和 dispatch.completed
```

图示一条成功执行路径。各订阅者独立工作，Channel 写入不必等 `dispatch.completed`，后者也不等写入。不要把两条流的到达顺序当作执行顺序。

1. **接收**：[Studio](../../../packages/studio/src/createStudio.ts) 在 Resident 接收后才发 `dispatch.accepted`（来源 `studio`）。此时 Resident 的 `queued`、`running` 甚至结束事件可能已先到。以 D1 关联，不因迟到的 accepted 把状态倒退。进程内相同「生产者、Pet、幂等键」共用接收结果；接收失败释放键。重复命中不再发 accepted，不保证重启后只执行一次。
2. **执行**：[Resident](../../../services/host/src/host/residentPetDispatch.ts) 发出的生命周期由 Studio 转为 `source=resident-pet`、`topic=petId` 的事件。排队后可能被替换（`superseded`）或打断（`interrupted`）。运行中可发非终态 `message`；本段以 `completed`、`waiting`、`interrupted` 或 `failed` 等结果结束。`waiting` 表示本段停下，Agent 尚未完成。
3. **送达**：[公开消息投影](../../../services/host/src/host/contracts.ts)只转发 `message.completed`，把 Q1 留在派发事件外层。工具调用和增量留在 Session。[Channel 插件](../../../plugins/channel/src/channelPlugin.ts)只接收 Channel scope、目标绑定正确且正文非空的公开回复，检查作者资格，保存正文和附件。未匹配的事件可能直接忽略；处理异常发 `channel.message_failed`。[存储](../../../plugins/channel/src/store/kysely/store.ts)按作者类型、作者 ID、`externalRef` 去重；已有记录不再发 created。查实际交付要看 Channel 历史，不能只看 D1 完成或未见错误。

## 四、审批恢复：同一线程，两次决定

```mermaid
sequenceDiagram
    participant S as Studio
    participant D as Studio Dispatch
    participant H as Host Session
    participant P as Pet Agent
    P-->>H: R1 暂停，提出审批 I1
    H-->>D: 已绑定的 R1 等待 I1
    D-->>S: dispatch.waiting D1
    S->>D: 提交 Q2，明确答复 I1
    D->>H: 在执行槽内校验目标、I1 和决定
    H-->>D: 当前运行 R1，暂停 I1，决定有效
    D->>D: 确认 D2 接续 D1
    D-->>S: 202 Q2
    H->>P: 按 I1 恢复 R1
    P-->>H: R1 再次暂停，提出审批 I2
    H-->>D: I1 已消费，R1 等待 I2
    D-->>S: dispatch.waiting D2，提示 I2
    S->>D: 提交 Q3，单独答复 I2
    D->>H: 校验目标、I2 和新决定
    H-->>D: 当前运行 R1，暂停 I2，决定有效
    D->>D: 确认 D3 接续 D2
    D-->>S: 202 Q3
    H->>P: 按 I2 恢复 R1
    P-->>H: R1 完成并回复 M1
    H-->>D: I2 已消费，完成并返回 M1
    D-->>S: 发布一次 M1 和 dispatch.completed D3
```

图中省略共同的 `petId`。下面是一份只含一个问题的示意请求，选项 ID 必须来自当前快照。答复者不传 `dispatchId` 或 `runId`。

```json
{
  "kind": "review",
  "petId": "P",
  "sessionId": "S",
  "requestId": "Q2",
  "interruptId": "I1",
  "value": { "decisions": [{ "interactionId": "A1", "selectedOptionId": "O1" }] }
}
```

- **谁提示，谁决定？** [Pet Head](../../../packages/studio/src/host/petHead.ts)直接监听 Resident 的 `waiting`。当 `human_review` 属于本 Channel 且有 Session 和来源消息时，Head 发关联原消息、按暂停点去重的提醒，不替用户选择。旧提醒不证明审批仍有效。这里的人工审批与 Supervisor 的 `review_current` 无关。
- **入口是什么？** CLI 使用 `dispatch <petId> --session <sessionId> --review-file review.json`；这是同一命令的输入类型，不是第二条队列。旧 App 的 `POST /pet-sessions/review` 仅补齐 `kind` 后走同一解析和处理函数。Studio 通过 [dispatch.review](../../../services/host/src/host/residentPetDispatch.ts) 指定 Session，TUI 对当前选中的 Session 发送 `interrupt.resume`。两者共用 [submitReviewAnswer](../../../services/host/src/host/residentPetCoordinator.ts)，占用同一 Pet 执行槽但不进入普通 FIFO。并发答复不排队。目标不存在返回 404；Studio 对已失效、与当前问题不符或忙碌等可当场拒绝的答复返回 409。重新读快照，不擅自改投别的 Session。
- **谁校验答复？** [Host Session](../../../services/host/src/agent/serverChatHandler.ts) 读取目标线程的当前运行和暂停，[校验决定](../../../services/host/src/pendingHumanReviewInterrupt.ts)，执行一次恢复并返回结果。普通消息“同意”、打断和切换 Session 都不能代替明确的答复。恢复沿用 R1。
- **谁核对归属？** [Resident 适配器](../../../services/host/src/residentPetHost.ts) 在新运行执行前拿到真实 R1，保存 Session、线程、R1、D1、范围、原消息和初始上下文。写入失败则不执行。首次暂停不再补写 I1。答复必须命中 Host 当前的 I1，R1 和线程也必须匹配。原归属缺失或矛盾时拒绝恢复。
- **何时增加一段？** [Dispatch](../../../services/host/src/host/dispatchContinuation.ts) 继承原范围和上下文，连同 D1 保存答复 D2、Q2、I1 和 `admitted`。成功后才发布 `running` 并确认接手。审批不产生普通输入的 `queued` 或 `accepted`。结算按 Host 返回的证据处理，通知丢失也不会改变归属。
- **独立 TUI 如何工作？** 本地 Host 直接校验原生答复，在进程内防重复。连接到 Resident 的 TUI 与 Studio 共用执行槽。TUI 答复 Studio 派发的暂停时，仍按原派发范围接续。若运行由 TUI 自己发起，只有原生交互入口可以恢复它。Resident 保留内部防重复记录，Studio 不能代答，快照也不显示派发回执。

## 五、失败、断线与重启：何时能再次提交

`202` 和 `run.started` 都只表示接手。HTTP 响应与 SSE 到达顺序不定。审批时，Dispatch 先保存受理状态。结算写入成功后再发布 Session 终态和派发结果。若写入失败，只报告失败，抑制未确认的完成和 Channel 回复。收到 `message.completed`、`interrupt.requested`、`error`、`run.interrupted`，或发生断线、超时、重连时，重读目标 Session 的快照。

[审批 Dispatch 的执行回执](../../../services/host/src/host/contracts.ts) 由 Resident 适配器在受理和结算时写入。[Studio 只读观察接口](../../../services/host/src/host/residentPetSessions.ts) 在 GET 和 SSE 首帧返回相同的 `snapshot: { version, session, reviewDispatchReceipt? }`。`session.pendingInterrupt` 表示当前待答问题。只有最近一次答复自身有 `dispatchId` 时，当前 Resident 才返回同级的 `reviewDispatchReceipt`，包括直接派发给 Pet 的答复。旧版协议仍允许缺少派发号。对账用回执中的 Q，不用 SSE 首帧的读取请求号。读取期间若运行或归属记录变化，观察接口在同一轮重试中重读两者。连续五次无法取得一致视图就让本次读取失败。通用 Agent Session 协议和 TUI 快照都不带派发回执。没有第二份审批状态，不保存选择内容。

[Resident 存储](../../../services/host/src/host/reviewDispatch.ts) 在同一个文件的 `studioReviews` 中保存归属和回执。每次替换文件同时提交两者。通用 Session 只读写自己的字段。只有 Resident 在加载旧文件时导入 `pendingDispatch`、`standaloneRunId` 和旧回执。旧记录仅有暂停号时，还要匹配当前暂停并取得原生运行号，受理时转为运行绑定。冲突或损坏的归属和回执会阻止加载，避免重新开放审批。原生交互和旧记录没有派发号时不补造 D。

例如，窗口 A 答复 I1 后，窗口 B 重读同一 Session，可以同时看到 `consumed(D2,Q2,I1)` 和待处理的 I2。**前者回答“原暂停是否已消费”，后者才是“现在能答什么”。** 只按同一 Pet、Session、Q、I 对账；最新回执不是历史账本，缺失或不匹配不等于成功，也不允许自动重发。

| 状态 | Host 有什么证据 | 客户端该怎么做 |
|---|---|---|
| `admitted` | 已保存受理记录，尚未完成结算 | 等待并刷新，不再次提交。 |
| `retryable` | 确认尚未执行（含原生恢复前的读取失败），重读仍是同一运行、同一暂停 | 只有快照仍给出同一 I1，才允许用户明确再次决定，使用新 Q。若 D2 失败，暂停仍归 D1，下一次接续仍指向 D1。 |
| `consumed` | 已进入执行器，原暂停已消失或被新暂停替代 | 不再答 I1。I2 需要新的选择。此状态不证明工具成功、任务完成或 Channel 已收到消息。 |
| `unknown` | 进入执行器后仍是 I1，或没有可靠结算证据，或结算保存失败，或重启时只找到 admitted | 不显示可提交的暂停，不自动重试，不放行目标 Session 的后续定向工作。需人工核实实际动作，不能凭暂停是否可见推断执行结果。 |

[TUI](../../../services/tui/src/session/sessionController.ts) 与 Studio 共用 Host 的防重复提交机制。当前 TUI 按请求号处理受理和刷新，尚无专门的 `unknown` 状态界面。审批按钮消失不等于审批成功。

受理写入失败时，Host 不执行答复。结算写入失败时，内存按 `unknown` 处理。重启只读到 `admitted` 也按 `unknown` 处理，哪怕原暂停已经消失。原生执行与 Resident 写入之间没有跨存储事务。队列、通知与 Channel 投递不参与这次原子写入，不能承诺崩溃后的消息补发。

## 六、排障时看哪一处

| 要回答的问题 | 入口 | 不能据此判断 |
|---|---|---|
| 有哪些派发在排队？ | `GET /dispatch/queues` 看各 Pet 当前执行槽与条目。审批占槽但不在普通队列里。 | 全局 waiting 不能定位哪个 Session 要审批。 |
| 刚刚发生了什么？ | `GET /events`，SSE `studio.event`，全局 [StudioEvent](../../../packages/studio/src/studioContract.ts)。 | 不是 Agent 全部操作，也不提供断点重放。 |
| 这个 Session 的执行过程？ | `GET /pet-sessions/events?petId=P&sessionId=S`，SSE `agent.session`，先发 `session.snapshot.result`，再发该 Session 的 [AgentServerMessage](../../../packages/agent-session/src/protocol.ts)。运行消息在 `type: 'event'` 内，按 Q 关联。 | 首帧请求号不是审批 Q；不能用 Studio `eventId` 关联两条流。 |
| 现在还能审批吗？ | `GET /pet-sessions/snapshot?petId=P&sessionId=S`，对照当前暂停和最近一次提交。 | 消息提醒、队列位置和旧事件都不能授权恢复。 |
| 用户实际收到了什么？ | 直接派发查目标 Session 的 `snapshot.session.timeline`。Channel 派发用 `GET /channels/context` 查历史，以作者和 `externalRef` 关联 M1。 | 没有看到实时事件不代表没有写入。 |

[总线](../../../packages/studio/src/studioEventBus.ts)仅在进程内投递。可以精确订阅 `source + topic`；各订阅者独立串行处理，不保证跨生产者的全局顺序。Studio HTTP 的全局与精确 Session 观察使用 Studio 权限，不向普通 Channel 成员开放。另一个 [Host Agent Session HTTP 入口](../../reference/api/studio.md#host-agent-session-http) 的 SSE 名为 `message`，不要与上面两种帧混用。

## Resident Dispatch controls

以下是 Host 内部 `resident.dispatch` 的控制面，不是 Studio HTTP 派发参数。队列和执行槽归 [Resident 协调器](../../../services/host/src/host/residentPetCoordinator.ts) 管理。普通派发按可执行项先后调度，不是全局严格 FIFO。异步检查就绪不等于预留，认领前要复核条目。队列、控制目标和生命周期事件均不跨 Resident 重启。

- `dispatch(request)`：同一 Resident 生命周期内不复用已接收的派发 ID。可信调用方可在显式 Session 和 scope 上选用 `idle-only`（不能立即开始则拒绝）或 `interrupt`（接收新输入并尝试打断该范围的当前执行）。两者都不回答审批。
- `stop(dispatchId)`：只针对快照中选中的活动条目。未启动则不发 Agent 请求；已执行则请求取消。确认收到取消请求不等于已取消。这是内部控制，不新增公开 Stop 接口；它不代替审批决定。
- `review(sessionId, request)`：显式提交当前暂停点的决定，保留原范围。Session 的公开读取接口不提供写方法。
- Stop 先阻止新写入，保留执行槽直到取消结算和状态确认完成。等待中的写入不入队、不发事件，取消或超时后不会补入队。仍可观察队列。若 Host Session 无法确认停止结果，继续阻止写入，刷新只重试同一线程的确认，不能以当前 TUI Session 代替。已有等待者共用一次自动重试，不重置期限。发现的原生暂停仍归被停止的派发。如果 Host 已确认结果但没有可靠的归属记录，报告失败，不再请求确认。
- `supersede(request, options)`：只在已有的同一 Session 和 scope 中替换明确指定的待执行项。任一 ID 过期、有歧义或越界，替换整体不生效。成功时旧项发 `superseded`，新项排到尾部，其他条目顺序不变。可另指定精确停止目标，停止回执 `requested`、`not_active` 或 `not_requested` 不改变前面的接收结果。

## 回归验证入口

- [Studio Core](../../../packages/studio/src/createStudio.test.ts)：回执、并发幂等、事件归属。[自动化插件](../../../tests/studio-e2e/src/automationPlugins.e2e.test.ts)：内外字段映射。
- [直接派发和原生 TUI](../../../tests/studio-e2e/src/petDispatchReview.test.ts) 用同一个脚本模型验证两种入口。直接派发从普通 `POST /dispatch` 开始，显式答复后沿用同一运行，回复只出现在目标 Session。分别在没有 Channel 插件和已安装但未参与派发的情况下验证。TUI 自己发起的运行只能由原生入口答复，Studio GET 和 SSE 首帧均不带派发回执。
- [Channel 与 Session](../../../tests/studio-e2e/src/channelSessions.test.ts) 验证绑定与公开回复。[审批和停止](../../../tests/studio-e2e/src/channelReviewStop.test.ts) 用脚本模型和计数工具，先通过新版 HTTP 入口答复 I1，再通过旧版入口答复 I2。分别验证连续运行、执行前失败后由用户重试，以及在两次答复之间正常关闭并重建 Host、FileSaver、Studio 和 Channel。重建时沿用原文件和 SQLite 数据库，核对 GET 和 SSE 首帧、线程、运行号、两次工具调用和一次最终回复。普通队列只在进程内有效，重建场景在重启后提交后续任务。
- [独立 Host](../../../services/host/src/serverHandlers.test.ts) 与 [TUI WebSocket](../../../services/tui/tests/localHostChat.bun.test.ts) 验证显式答复、并发、重连和本地存储边界。
- [Session 观察](../../../services/host/src/host/residentPetSessions.test.ts) 验证跨受理和结算的快照。[归属与恢复](../../../services/host/src/host/dispatchContinuation.test.ts) 在临时文件上重建 Resident，分别验证两次暂停、仅有受理记录、写入失败和旧字段导入。这组测试注入原生结果，不模拟进程强杀或断电。接口字段见 [Studio API](../../reference/api/studio.md#exact-pet-session-observation-and-review)。
