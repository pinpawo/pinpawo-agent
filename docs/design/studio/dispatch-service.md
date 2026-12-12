# Dispatch、Studio Event 与审批恢复

**同一次 Agent 运行，为什么能看到三个 dispatchId？** 假设工作需要两次审批：第一段 D1 等待 I1，用户答复后 D2 等待 I2，再答复后 D3 完成。Host 在同一个 Session 的同一个线程上恢复两次，Agent 的 `runId` 始终是 R1。D2、D3 分别记录谁接续了哪一段，不是把原工作重做两次。

> 设计草稿，按实现核对。下文使用进程内字段。基线 `2a8b2e05` 的 Studio 回执和事件仍用 `invocationId`，Resident 已用 `dispatchId`。[#1156](https://github.com/pinpawo/pinpawo-agent/pull/1156) 统一进程内名称，不改旧 HTTP 字段。[#1157](https://github.com/pinpawo/pinpawo-agent/pull/1157) 为审批类型的 Dispatch 保留执行回执。旧 Host 不提供这项证据；不能把缺字段当成审批成功或可以重试。

## 一、谁做决定，谁发通知

`dispatch` 是把工作交给一个 Pet 的动作。Studio Event 是“发生过什么”的通知。**Studio 对 Pet Agent 的写操作由 Resident Dispatch 统一接收。** 普通输入进队列，定向打断按目标处理，审批答复不进普通队列。消息和审批共用 `POST /dispatch`，不把审批决定变成普通任务。定向打断仍是可信内部操作。Session 负责读取、校验和原生恢复。事件只通知，不回放执行。

```mermaid
flowchart TB
    C["Channel 消息存储"] -->|channel.message.created| B["Studio Event Bus"]
    B -->|按 Channel 订阅| H["Pet Head"]
    H -->|选择派发| P["Channel 插件"]
    A["Scheduler / Trigger"] -->|inputs.run| P
    P -->|Session 与 scope| S["Studio.dispatch"]
    W["POST /dispatch"] -->|普通输入，无 Channel scope| S
    S -->|输入或定向打断| R["Resident Dispatch"]
    W -->|kind: review，原派发范围| R
    S -->|dispatch.accepted| B
    R -->|可执行的工作| G["Host Session 与 Agent 图"]
    G -->|执行结果与公开消息| R
    R -->|生命周期经 Studio 转发| B
    B -->|dispatch.message| P
    P -->|保存公开回复| C
    B -->|studio.event| E["GET /events"]
    G -->|agent.session| T["GET /pet-sessions/events"]
    V["TUI：原派发的审批"] -->|共用校验与执行槽| R
```

- **用户消息**先写入 Channel。在线 Pet Head 订阅本 Channel 的新消息，可忽略、直接回复或派发。Channel 插件核对成员，复用或预留该 Pet 的 Session。没有既有绑定时，Head 路径用 `idle-only`；有绑定时，按该绑定派发。不是每条消息都会产生 Dispatch。
- **定时和触发任务**通过 Channel 的 `inputs.run` 进入相同的派发路径。来源是自动化记录，不一定有原始用户消息；不要人为补一个 `sourceMessageId`。
- **普通 HTTP 输入**仅接受 `petId`、`request` 和可选的 `metadata`、`idempotencyKey`。不能指定 Session、scope、origin、附件或 delivery。没有显式目标时沿用活动 Session；不能据此推断派发属于某个 Channel。`metadata` 只在 Studio 回执回显，不是给模型的指令。
- **审批答复**也走 `POST /dispatch`，显式指定 `kind: "review"` 和目标 Session。普通消息和附件、metadata 不能替代结构化决定。只有匹配到派发来源时，Host 才为这次恢复生成一段新的 Dispatch 记录。

## 二、用哪个 ID 关联

下表的字母只用于读图，不是新的协议字段。客户端不需要构造一条包含所有 ID 的请求。

| 层 | 字段 | 用途和变化时机 |
|---|---|---|
| Channel | `channelId`、`petId` | 前者确定共享空间，后者识别 Pet 实例。Channel 派发的 `scope = { namespace: 'channel', id: channelId }` 是可信业务范围，不是消息 ID。 |
| 消息来源 | `origin.id`、`sourceMessageId` | Head 派发时，Channel 类型的 origin 指原始公开消息 M0。原生图执行前保存为 `pendingDispatch.sourceMessageId`，恢复时用于关联原消息和审批提醒。并非所有 Studio Event 都透出它。 |
| Session | `sessionId` → `threadId` | 客户端按 `petId + sessionId` 找 Session S。Host 从注册表读出图线程 T，用它定位 checkpoint。切换 TUI 当前会话不改变显式寻址的 S。 |
| Dispatch | `dispatchId`、`resumesDispatchId` | 前者标记一段派发；后者只在接续时指向**留下当前暂停点**的那段。例：D3 指 D2，D2 指 D1。不是始终回指 D1，也不是按时间找上一条事件。 |
| Studio Event | `eventId`、`source`、`topic` | 一次发布一个事件 ID，多订阅者看到相同 ID。一次派发产生多个事件。来源和主题用于路由，不是权限、队列位置或可重放游标。 |
| Host / Agent Session | `requestId` | Q1 是普通派发开始执行时 Host 生成的请求号。Q2、Q3 是答复者分别提供的新请求号，用于对应回执与运行事件。`session.snapshot.result` 也有自己的请求号。 |
| 原生暂停 | `interruptId` | I1 是图当前的暂停点。答复要精确命中它。若之后出现 I2，旧决定不能沿用。 |
| 审批内容 | `interactionId`、`selectedOptionId` | 一次暂停可以有多个问题。逐项对齐 `payload.interactions`，选择本项 `options[].id`，按需带 `input`。内部 `reviewId` 是问题的内部表示，不是第二个暂停 ID。 |
| Agent | `runId` | R1 属于 Agent 状态。新输入进入图时生成；原生审批恢复不重置。事件名 `run.started` 不意味着生成了新的 Agent `runId`。 |
| Supervisor | `workItemId`、`delegationId` | 一个是计划或独立工作项，另一个是一次具体委托。同一项可以再次委托。两者都不负责审批寻址或 Channel 消息去重。 |
| 交付 | `message.messageId` → `externalRef`、Channel `messageId` | Agent 公开回复 M1 的 ID 用作外部引用。Channel 新建消息 C1，另分配自己的 ID。没有独立回复 ID 时适配器可以回退到 `requestId`，不能因此混用两种语义。 |

**只在明确的协议边界换名。** [HTTP 插件](../../../plugins/studio-http/src/studioHttpPlugin.ts)将直接派发回执、Studio 和 Resident 的 `dispatch.*` 事件中的 D 序列化为 `invocationId`，接续关系为 `resumesInvocationId`。Scheduler、Trigger 的 HTTP 回执及 Scheduler 事件的嵌套回执保留 `receipt.invocationId`。`GET /dispatch/queues` 与 Studio 快照中审批执行回执的 `dispatchId` 仍用进程内名称。不要全局替换字段：[AgentInvocationRequest.invocationId](../../../packages/agent-contracts/src/invocation.ts) 属于另一种调用。PinPawo 已无贯穿这套流程的业务 `taskId`；框架内部的同名字段不参与映射。

依据：[Session 注册表](../../../services/host/src/session/tuiSessionRegistry.ts)、[图输入](../../../services/host/src/agent/agentGraphService.ts)、[运行状态](../../../packages/pet-agent/src/agent/orchestrator/state.ts)、[委托执行](../../../packages/pet-agent/src/agent/orchestrator/runtime/executeSelectedWorkTool.ts)、[审批类型](../../../packages/agent-contracts/src/interaction.ts)。

## 三、普通派发：接收、执行、送达是三件事

```mermaid
sequenceDiagram
    participant C as Channel 插件
    participant S as Studio
    participant H as Resident Host
    participant G as Agent Session
    participant B as Studio Event Bus
    C->>S: dispatch(Pet, S, scope, request)
    S->>H: 提交 D1
    H-->>B: dispatch.queued(D1)，经 Studio 转发
    par Studio 收到接收确认
        S-->>B: dispatch.accepted(D1)
        S-->>C: 回执 D1
    and Host 选中可执行项
        H-->>B: dispatch.running(D1, Q1)
        H->>H: 构造新输入，保存 D1 与 R1 的归属
        H->>G: 执行 Q1，R1
        G-->>H: message.completed(Q1, M1, text, deliverables)
        H-->>B: dispatch.message(D1, Q1, message=M1)
        H-->>B: dispatch.completed(D1, Q1)
    end
    B-->>C: 订阅方处理 dispatch.message
    alt 公开回复非空、归属匹配、首次写入成功
        C-->>B: channel.message.created(C1, externalRef=M1)
    else 写入失败
        C-->>B: channel.message_failed(externalRef=M1)
    end
```

图示一条成功执行路径。各订阅者独立工作，Channel 写入不必等 `dispatch.completed`，后者也不等写入。不要把两条流的到达顺序当作执行顺序。

1. **接收**：[Studio](../../../packages/studio/src/createStudio.ts) 在 Resident 接收后才发 `dispatch.accepted`（来源 `studio`）。此时 Resident 的 `queued`、`running` 甚至结束事件可能已先到。以 D1 关联，不因迟到的 accepted 把状态倒退。进程内相同「生产者、Pet、幂等键」共用接收结果；接收失败释放键。重复命中不再发 accepted，不保证重启后只执行一次。
2. **执行**：[Resident](../../../services/host/src/host/residentPetDispatch.ts) 发出的生命周期由 Studio 转为 `source=resident-pet`、`topic=petId` 的事件。排队后可能被替换（`superseded`）或打断（`interrupted`）。运行中可发非终态 `message`；本段以 `completed`、`waiting`、`interrupted` 或 `failed` 等结果结束。`waiting` 表示本段停下，Agent 尚未完成。
3. **送达**：[公开消息投影](../../../services/host/src/host/contracts.ts)只转发 `message.completed`，把 Q1 留在派发事件外层。工具调用和增量留在 Session。[Channel 插件](../../../plugins/channel/src/channelPlugin.ts)只接收 Channel scope、目标绑定正确且正文非空的公开回复，检查作者资格，保存正文和附件。未匹配的事件可能直接忽略；处理异常发 `channel.message_failed`。[存储](../../../plugins/channel/src/store/kysely/store.ts)按作者类型、作者 ID、`externalRef` 去重；已有记录不再发 created。查实际交付要看 Channel 历史，不能只看 D1 完成或未见错误。

## 四、审批恢复：同一线程，两次决定

```mermaid
sequenceDiagram
    participant U as Studio 客户端
    participant H as Resident Dispatch 与 Host Session
    participant G as 图线程 T，运行 R1
    participant B as Studio Event Bus
    H->>H: 图执行前保存 pendingDispatch(D1, R1, scope, 来源与上下文)
    G-->>H: 暂停 I1
    H->>H: 补记 I1
    H-->>B: dispatch.waiting(D1, Q1, I1)
    U->>H: 读 S 的快照，得到 I1 与问题列表
    U->>H: POST /dispatch(review, S, Q2, I1, decisions)
    H->>H: 独占 Pet 执行槽，核对 R1、I1、派发归属和决定
    H-->>B: dispatch.running(D2, Q2, resumesDispatchId=D1)
    H->>H: 保存 admitted(D2, Q2, I1)
    H-->>U: 202(Q2)，Session 流另发 run.started(Q2)
    H->>G: Command.resume 按 I1 恢复
    G-->>H: 新暂停 I2
    H->>H: 一次保存 consumed(D2, Q2, I1) 和 pendingDispatch(D2, R1, I2)
    H-->>U: interrupt.requested(Q2, I2)
    H-->>B: dispatch.waiting(D2, Q2, I2)
    U->>H: 刷新快照，用户对 I2 重新选择
    U->>H: POST /dispatch(review, S, Q3, I2, decisions)
    H-->>B: 再次核对后 dispatch.running(D3, Q3, resumesDispatchId=D2)
    H->>H: 保存 admitted(D3, Q3, I2)
    H-->>U: 202(Q3)，Session 流另发 run.started(Q3)
    H->>G: Command.resume 按 I2 恢复
    G-->>H: 公开回复 M1，已无暂停
    H-->>B: dispatch.message(D3, Q3, M1)
    H->>H: 一次保存 consumed(D3, Q3, I2) 并清除 pendingDispatch
    H-->>U: message.completed(Q3, M1)
    H-->>B: dispatch.completed(D3, Q3)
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
- **何时增加一段？** Host 读取原生暂停并[校验决定](../../../services/host/src/pendingHumanReviewInterrupt.ts)。确认属于原派发后，[attributeReviewDispatch](../../../services/host/src/host/dispatchContinuation.ts) 才创建 D2，继承原范围与上下文，直接从 running 开始，没有普通 queued 或 Studio accepted。D2 的 running 本身也不证明决定已受理。
- **如何确认归属？** Host 构造新输入后、调用图之前，先把 R1 及 D1 的范围、来源和上下文写到 S 的注册表。保存失败则不执行。暂停时补记 I1。如果这一次补记失败且原归属完整，仍发等待通知，重启后也可用同一线程上读到的 R1 与当前 I1 核对：R1 必须匹配已保存的运行，I1 必须匹配用户选择的当前暂停点和任何已保存的暂停号。旧版仅有精确 I1 的合法派发记录仍可用。不能按“本 Session 最近一条”猜测，也不允许把缺失记录当成独立会话。
- **独立 TUI 会话呢？** 只有原生交互入口能恢复由它发起、且已记录同一运行的独立暂停。Studio 不能代答。旧版不含任何归属证据的暂停会被拒绝；升级前先处理这类待审项。
- **何时增加一个 run？** 图适配器将决定转成 `new Command({ resume: { [interruptId]: value } })`，不调用 `buildOrchestratorRunInput`。普通消息“同意”、再次派发、`delivery: 'interrupt'` 和 `session.resume` 都不是原生审批答复。按普通输入进入图才新建运行；即使复用了工作项，也不能据此当作同一次审批恢复。

## 五、失败、断线与重启：何时能再次提交

`202` 和 `run.started` 都只表示接手。HTTP 响应与 SSE 到达顺序不定。审批时，Host 先保存受理状态，结算后再发布相应的 **Session** 终态通知。Studio 生命周期可能更早出现。收到 `message.completed`、`interrupt.requested`、`error`、`run.interrupted`，或发生断线、超时、重连时，重读目标 Session 的快照。

[审批 Dispatch 的执行回执](../../../services/host/src/host/contracts.ts) 由 Host 在受理和结算时写入。[Studio 只读观察接口](../../../services/host/src/host/residentPetSessions.ts) 在 GET 和 SSE 首帧返回相同的 `snapshot: { version, session, reviewDispatchReceipt? }`。其中 `session.pendingInterrupt` 表示当前待答问题；同级的 `reviewDispatchReceipt` 仅记录最近一次的 `dispatchId`、`requestId`、`interruptId` 和 `status`。对账用回执中的 Q，不用 SSE 首帧的读取请求号。读取期间若回执变化，Host 重读快照，不将旧暂停与新回执拼在一起。通用 Agent Session 协议和 TUI 快照都不带派发回执。没有第二份审批状态，不保存选择内容。

独立 TUI 执行和旧草稿中缺少派发号的记录不补造 D。旧草稿的受理状态只在注册表读取时迁入；重启后无法确认的受理按 `unknown` 处理。

例如，窗口 A 答复 I1 后，窗口 B 重读同一 Session，可以同时看到 `consumed(D2,Q2,I1)` 和待处理的 I2。**前者回答“那次决定有没有被图消费”，后者才是“现在能答什么”。** 只按同一 Pet、Session、Q、I 对账；最新回执不是历史账本，缺失或不匹配不等于成功，也不允许自动重发。

| 状态 | Host 有什么证据 | 客户端该怎么做 |
|---|---|---|
| `admitted` | 已保存受理记录，尚未完成结算 | 等待并刷新，不再次提交。 |
| `retryable` | 确认尚未执行（含原生适配器在 Command 前读取失败），重读仍是同一运行、同一暂停 | 只有快照仍给出同一 I1，才允许用户明确再次决定，使用新 Q。若 D2 失败，暂停仍归 D1，下一次接续仍指向 D1。 |
| `consumed` | 已进入执行器，原暂停已消失或被新暂停替代 | 不再答 I1。I2 需要新的选择。此状态不证明工具成功、任务完成或 Channel 已收到消息。 |
| `unknown` | 进入执行器后仍是 I1，或没有可靠结算证据，或结算保存失败，或重启时只找到 admitted | 不显示可提交的暂停，不自动重试，不放行目标 Session 的后续定向工作。需人工核实实际动作，不能根据旧 checkpoint 推断没有副作用。 |

[TUI](../../../services/tui/src/session/sessionController.ts) 与 Studio 共用 Host 的防重复提交机制。当前 TUI 按请求号处理受理和刷新，尚无专门的 `unknown` 状态界面。审批按钮消失不等于审批成功。

首次受理记录保存失败时，Host 不进入执行器。若客户端没拿到回执，不代表 Host 没有接手。不要用换一个请求号、重发普通消息或重启来绕过不确定状态。[reviewDispatch](../../../services/host/src/host/reviewDispatch.ts) 统一判断受理和结算；[serverTuiSessions](../../../services/host/src/session/serverTuiSessions.ts) 在同一次写入中保存回执和暂停归属。注册表持久化这两项，不等于持久化了工作队列或通知流。

## 六、排障时看哪一处

| 要回答的问题 | 入口 | 不能据此判断 |
|---|---|---|
| 有哪些派发在排队？ | `GET /dispatch/queues` 看各 Pet 当前执行槽与条目。审批占槽但不在普通队列里。 | 全局 waiting 不能定位哪个 Session 要审批。 |
| 刚刚发生了什么？ | `GET /events`，SSE `studio.event`，全局 [StudioEvent](../../../packages/studio/src/studioContract.ts)。 | 不是 Agent 全部操作，也不提供断点重放。 |
| 这个 Session 的执行过程？ | `GET /pet-sessions/events?petId=P&sessionId=S`，SSE `agent.session`，先发 `session.snapshot.result`，再发该 Session 的 [AgentServerMessage](../../../packages/agent-session/src/protocol.ts)。运行消息在 `type: 'event'` 内，按 Q 关联。 | 首帧请求号不是审批 Q；不能用 Studio `eventId` 关联两条流。 |
| 现在还能审批吗？ | `GET /pet-sessions/snapshot?petId=P&sessionId=S`，对照当前暂停和最近一次提交。 | 消息提醒、队列位置和旧事件都不能授权恢复。 |
| 用户实际收到了什么？ | `GET /channels/context` 查目标 Channel 历史，以作者和 `externalRef` 关联 M1。 | 没有看到实时事件不代表没有写入。 |

[总线](../../../packages/studio/src/studioEventBus.ts)仅在进程内投递。可以精确订阅 `source + topic`；各订阅者独立串行处理，不保证跨生产者的全局顺序。Studio HTTP 的全局与精确 Session 观察使用 Studio 权限，不向普通 Channel 成员开放。另一个 [Host Agent Session HTTP 入口](../../reference/api/studio.md#host-agent-session-http) 的 SSE 名为 `message`，不要与上面两种帧混用。

## Resident Dispatch controls

以下是 Host 内部 `resident.dispatch` 的控制面，不是 Studio HTTP 派发参数。队列和执行槽归 [Resident 协调器](../../../services/host/src/host/residentPetCoordinator.ts) 管理。普通派发按可执行项先后调度，不是全局严格 FIFO。异步检查就绪不等于预留，认领前要复核条目。队列、控制目标和生命周期事件均不跨 Resident 重启。

- `dispatch(request)`：同一 Resident 生命周期内不复用已接收的派发 ID。可信调用方可在显式 Session 和 scope 上选用 `idle-only`（不能立即开始则拒绝）或 `interrupt`（接收新输入并尝试打断该范围的当前执行）。两者都不回答审批。
- `stop(dispatchId)`：只针对快照中选中的活动条目。未启动则不发 Agent 请求；已执行则请求取消。确认收到取消请求不等于已取消。这是内部控制，不新增公开 Stop 接口；它不代替审批决定。
- `review(sessionId, request)`：显式提交当前暂停点的决定，保留原范围。Session 的公开读取接口不提供写方法。
- Stop 先阻止新写入，保留执行槽直到取消结算和状态确认完成。等待中的写入不入队、不发事件，取消或超时后不会补入队。仍可观察队列。若读 checkpoint 失败，继续阻止写入，刷新只重试同一线程的确认，不能以当前 TUI Session 代替。已有等待者共用一次自动重试，不重置期限。发现的原生暂停仍归被停止的派发。如果已确认图结果但没有可靠的归属记录，报告失败，不重试图读取。
- `supersede(request, options)`：只在已有的同一 Session 和 scope 中替换明确指定的待执行项。任一 ID 过期、有歧义或越界，替换整体不生效。成功时旧项发 `superseded`，新项排到尾部，其他条目顺序不变。可另指定精确停止目标，停止回执 `requested`、`not_active` 或 `not_requested` 不改变前面的接收结果。

## 回归验证入口

- [Studio Core](../../../packages/studio/src/createStudio.test.ts)：回执、并发幂等、事件归属。[自动化插件](../../../tests/studio-e2e/src/automationPlugins.e2e.test.ts)：内外字段映射。
- [Channel 与 Session](../../../tests/studio-e2e/src/channelSessions.test.ts)：绑定与公开回复。[审批和停止](../../../tests/studio-e2e/src/channelReviewStop.test.ts)：可重试的启动失败、连续两次暂停、相同线程和运行、一次恢复交付。这里用脚本模型验证协议，不评价真实模型。
- [Session 审批](../../../services/host/src/host/residentPetSessions.test.ts)、[注册表](../../../services/host/src/session/serverTuiSessions.test.ts)：失败、阻止重复答复及重启后的状态。接口字段见 [Studio API](../../reference/api/studio.md#exact-pet-session-observation-and-review)。
