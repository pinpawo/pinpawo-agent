# Channel 模型（#943 重新设计）

> 状态：已实现（Channel 侧 PR #958，存储 PR #959，Studio 客户身份见下文"身份"）
> 更新：2026-10-14
> 来源：PR #956 评审后的设计回顾。本文取代 [Channel 寻址、执行与状态](channel-addressing-and-execution.md)
> 中关于目标/修订、参与者登记、Plugin 输入作者、Pet 输出路径和执行/审批观察的部分；寻址语法、replyTo 和 session 绑定规则不变。

## 原则

- **Channel 是自然对话的空间，不是定目标的地方。** 没有必填的目标/范围，也没有修订历史。
- **Channel 是一等实体**，有自己的一行记录；不从消息日志推导。
- **所有参与者都是成员**，成员只分 `human` 和 `pet` 两类。human 背后是人还是外部 agent，Channel 不关心。
  Channel 里没有 operator 角色：持本机 token 的人在 Channel 里也只是一个客户身份（见"身份"），读写要先成为成员。
  它唯一多出的权力是管理任何 Channel 的成员，保证 Channel 总能被修复（见"规则"）。
- **作者是事实**：按写入时原样保存，读出时不投影、不随配置改变。
- **身份由 Studio 提供**：Channel 不存用户目录，也不认证凭据，只接收已认证的 principal 并检查成员关系。
- **schedule / trigger 是 Pet 的自发行为**：它们驱动某个 Pet 在某个 Channel 里推进工作，本身不是发言者。
- **持久化可替换**：存储放在 `ChannelStore` 接口后面，接口只做数据操作。

## 解散 Channel

- `GET /channels/context` 返回当前认证主体可见的 `canDissolve`。仅在它为 `true` 时显示解散入口，旧 Host 缺失字段时不显示；真正执行时仍由 Host 重新校验。

- `POST /channels/dissolve`，请求为 `{ channelId, confirm: true }`。只认认证主体与保存的创建者 ID；普通成员与不是创建者的本机 Host token 均不可执行。
- 先阻止该 Channel 接收新操作及 Pet 创建/重开，等所属 Pet 停止并结束，再在一笔数据库事务中删除 Channel、聊天消息（包括附件引用）、成员、加入申请和 Channel Session 绑定。其他 Channel 不受影响。成功返回 `{ dissolved: true }`，已不存在的 Channel 返回 404。
- Pet 停止失败时不删 Channel 历史；已经结束的 Pet 不会回滚，可以重试。解散不是底层文件擦除：工作目录、附件实体及 Pet 私有 checkpoint 由各自的存储生命周期管理，不由 Channel 按消息引用直接删除。

## Channel 数据

```sql
CREATE TABLE channels (
  channel_id      TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  description     TEXT,
  prompt          TEXT,                            -- 可选的 Channel 协作提示词
  workdir         TEXT,                            -- 可选的 Host 侧执行目录，创建后不可变
  created_by_kind TEXT NOT NULL CHECK(created_by_kind IN ('human','pet')),
  created_by_id   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE channel_members (
  channel_id  TEXT NOT NULL REFERENCES channels(channel_id),
  member_kind TEXT NOT NULL CHECK(member_kind IN ('human','pet')),
  member_id   TEXT NOT NULL,
  joined_at   TEXT NOT NULL,
  left_at     TEXT,                                -- NULL = 当前成员
  PRIMARY KEY(channel_id, member_kind, member_id)
);
CREATE INDEX channel_members_by_member ON channel_members(member_kind, member_id) WHERE left_at IS NULL;

CREATE TABLE channel_messages (
  sequence    INTEGER PRIMARY KEY AUTOINCREMENT,  -- 分页游标
  message_id  TEXT NOT NULL UNIQUE,
  channel_id  TEXT NOT NULL REFERENCES channels(channel_id),
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human','pet')),
  author_id   TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  external_ref TEXT,                              -- 来自外部系统的消息 id（如 Agent Session 消息 id），用于幂等写入
  data        TEXT NOT NULL,                      -- body、replyTo、mentions
  UNIQUE(author_kind, author_id, external_ref)
);
CREATE INDEX channel_message_history ON channel_messages(channel_id, sequence);

CREATE TABLE channel_sessions (                   -- 保留：Channel 里的某个 Pet 用哪个 session
  channel_id TEXT NOT NULL REFERENCES channels(channel_id),
  pet_id     TEXT NOT NULL,
  session_id TEXT NOT NULL,
  registered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(channel_id, pet_id), UNIQUE(pet_id, session_id)
);
```

除上面四张表外，`channel_join_requests` 独立保存每个申请人的最新入群申请。`channel_outputs`、`channel_tool_call_messages`、`channel_tool_calls`、`channel_executions`、
`channel_interrupt_notifications` 都去掉：它们是 Pet 运行过程（工具调用、dispatch 生命周期、审批）的副本，
属于 Host 和 Agent Session。

- 成员关系同时决定能否访问、发言、被 @。离开设置 `left_at`；重新加入清空它。历史消息不受影响。

## 申请加入 Channel

- 申请者登录并设置显示名后，使用当前 Host 下的 Channel UUID 作为加入码。它只定位 Channel，不是访问凭据；申请不会出现在成员名单，也不授予历史或发言权限。
- `GET /channels/join-requests` 读本人申请；加 `channelId` 仅该 Channel 当前仍在群的创建者可读待处理申请。提交、撤回、审批分别使用同一路径的 POST、`/withdraw`、`/decide`。
- 创建者按具体 `requestId` 决策；批准和写入成员在同一个 Channel 事务内完成，提交后才发送成员加入事件。重新申请生成新的 ID；旧操作不能批准新申请。
- 直接添加人类成员仅限创建者或 Studio 管理端恢复操作；已有待审申请必须走审批入口。创建者不在群或身份已撤销时不接收新申请，不自动转授给其他成员。

## 规则

- **访问**：请求必须带 Studio 认证后的 principal。不是当前成员的请求返回 403；下述 Studio authority 管理例外不授予读消息或发言权限。
- **协作提示词**：当前成员可读；仅 Studio authority 可在创建时设置非空提示词，或在之后修改、清空提示词。普通客户端可以创建无提示词的 Channel，但创建者仍不可修改提示词。Studio authority 不在成员中时仅可单独修改提示词；同时修改标题或说明仍要求成员身份。它只表达协作意图，不改变 Host / PET 安全边界、工具权限或用户授权，也不保证模型遵循。
- **执行目录**：Studio authority 可在创建 Channel 时设置 `workdir`；同一 Channel 的 Pet 使用同一目录，不支持 Pet 覆盖或后续修改。Host 在装配 Pet 时相对 Studio workdir 解析并校验；未设置时使用 Studio workdir。目录无效时装配报错，不降级。它只是路径基准，不是文件系统隔离；Studio 状态与独立配置的 Plugin 根不随之移动。参见 [Channel API](../../reference/api/studio.md#channel-messages-and-addressing)。
- **发言**：作者来自 principal，请求正文不能指定作者。
- **寻址**：只能 @ 当前成员；Pet 回复里的 @ 也按当前 Channel 的成员解析。
- **创建 Channel、增删成员**：Studio 的访问层决定谁能调用；Channel 要求操作者是成员。
  不能移除最后一个人类成员（返回 409），所以 Channel 不会只剩 Pet。持本机 token（`studio` 范围）的调用方
  不是成员也能列出所有 Channel（`GET /channels?all=true`）、查看和增删任何 Channel 的成员，但读消息、发言仍要先加入。
  创建时仅加入人类创建者；Pet Instance 通过生命周期入口创建或重新开放，并属于固定的 owner Channel。
- **Pet 视角**：`channel_read_context` 返回 Channel 的标题、说明、可选协作提示词、成员和分页消息。
  协作提示词按运行作用域注入；提示词设计见 [Channel 协作提示词草案](channel-collaboration-prompt.md)。

## Pet 在 Channel 里

- **Pet 的消息就是普通消息。** Channel 校验 resident 的 Channel scope、绑定 session 和成员身份后，将公开最终回复写入 `channel_messages`，作者为 `pet:<id>`，Agent Session 消息 id 作为 `external_ref` 去重。Human 与 Pet Instance 是对等生产者，保存后发布相同的实时消息事件；工具调用和私有过程不写入 Timeline。
- **@ 只记录寻址。** 当前成员的 mentions 和同 Channel 的 `replyTo` 随消息保存；Channel 不决定回应或 dispatch。每个在线 Pet Instance 的 Head 独立判断是否忽略、直接回复或请求 Host dispatch；@ 本身不保证启动。
- **过程不存，成员也不看过程。** Pet 的 operation（工具执行等）、subagent 消息和运行状态（排队、运行、等待审批、失败）
  不写进 Channel，Channel 成员只能看到主对话的公开消息（和下面的"正在输入"）。持本机 token 的人仍可通过 `channel_sessions` 找到 session，
  用已有的 Pet session 视图（`PetSessionView`，`/pet-sessions/snapshot|events|review`，#925）查看过程并处理审批；
  这属于全局 Studio API，不是 Channel 成员权限。
- **正在输入是在场状态，不是过程。** Pet 在本 Channel 的 run 处于 running 时，所有成员都能看到它"正在输入"；
  排队、等待审批、结束都不算。Channel 从 Host 的 dispatch 生命周期（`scope:{namespace:'channel'}`）在内存里维护这一状态，
  不落库、不写进时间线；`GET /channels/context` 返回 `working: [{participantId, since}]`（只含当前成员），
  变化时发布 `channel.working {channelId, participantId, working}`。Host 重启时 run 本来也会结束，内存从空开始即可。
  `channel_read_context`（Pet 视角）不带这一项。
## 事件

新消息提交后，`ChannelService.subscribe` 按注册顺序向当前订阅者实时广播 `channel.message.created`，不等待异步处理，并隔离订阅者失败；异步处理可重叠，并发写入不保证发布顺序。Channel 同时将事件转发到 Studio 事件总线；该总线保留每个订阅者独立的进程内 FIFO：在线订阅者处理慢时，后续事件可能在其队列中等待，但不阻塞其他订阅者。这不是持久队列；退订或离线期间错过的事件不补发、不重放，历史仍可查询。Channel 不追踪消费者、ack 或消费游标，也不提供 outbox 或 exactly-once 保证。Channel 不替订阅者选择是否回应。新消息使用 Channel id 作为生产者自己的 topic；Pet Instance 精确订阅所属 Channel，其他 Channel 的消息不会进入该订阅者的待处理工作。topic 仅用于路由，不替代成员校验或授权。

## schedule / trigger

- Channel 的 `inputs` hook 改为 `run(channelId, petId, request, origin)`，`origin = {kind: 'scheduler' | 'trigger', id}`。
- Channel 只校验 Pet 是该 Channel 的成员，然后用 (channel, pet) 的 session 和 `scope:{namespace:'channel'}` 派发。
  Pet 的公开消息照常以 Pet 身份写入 `channel_messages`；@ 不触发派发。
- 指令不写入 Channel 时间线，只进入 Pet 的 session，封装为
  `{type:'channel_task', version:1, channelId, origin, body}`（没有 author）。
- `run()` 返回 Host 的派发回执（invocationId）和 sessionId。触发记录和原始指令由 scheduler / trigger 自己的 delivery 日志保存，
  关联方向是它们指向 Channel。

## 身份（Studio）

- 以前 Host 只有一个共享 Bearer（`~/.pinpawo/local-server-token`）。现在是客户身份：Studio 维护 `studio_clients(client_id, label, created_at, revoked_at)` 和
  `studio_client_keys(key_hash, client_id, created_at, revoked_at)`，key 只存 SHA-256。表建在 [Studio 存储](storage.md) 里，存储接口是 `ClientStore`
  （[`packages/studio/src/clients/`](../../../packages/studio/src/clients/)）。
- 本机 token 对应普通客户 `local`（启动时登记），额外拥有全局 Studio API（dispatch、events、pets、pet-sessions、clients）的权限；
  其他客户只能访问以 `authorization: 'client'` 注册的路由，目前就是 Channel 路由。
- `studio-http` 统一认证，把 `principal = {clientId, scope: 'studio' | 'client'}` 放进 `StudioHttpRouteRequest`。
  Channel 把它当作 `human:<clientId>` 使用；label 向 Studio 查询；只有未吊销的客户能被加为 human 成员。
- 管理入口：`pinpawo-studio clients add <id> --label <name>`（key 只在创建时打印一次）、`clients add-key`、`clients revoke`、`clients list`，
  对应 HTTP 的 `/clients*`。
- 谁能管理成员：任何当前成员（不区分角色），以及本机 token；最后一个人类成员不能被移除。
- 已知限制：`/events` 是全局事件流，只给本机 token；其他客户看 Channel 只能轮询。

## 存储接口

```ts
interface ChannelStore {
  transaction<T>(run: () => T): T;
  createChannel(row: ChannelRow): void;
  updateChannel(channelId: string, patch: { title?: string; description?: string | null; prompt?: string | null }): void;
  getChannel(channelId: string): ChannelRow | undefined;
  listChannels(filter: { member?: MemberRef }, page: Page): PageOf<ChannelRow>;
  listMembers(channelId: string): ChannelMemberRow[];
  upsertMember(row: ChannelMemberRow): void;
  appendMessage(row: ChannelMessageRow): ChannelMessageRow;     // 带 external_ref 时幂等
  getMessage(channelId: string, messageId: string): ChannelMessageRow | undefined;
  readMessages(channelId: string, range: MessageRange): MessagePage; // 默认最近一页；after 往后、before 往前
  getSession(channelId: string, petId: string): ChannelSessionRow | undefined;
  reserveSession(row: ChannelSessionRow): ChannelSessionRow;
  confirmSession(row: ChannelSessionRow): void;
  listSessions(channelId: string): ChannelSessionRow[];
}
```

接口不做权限判断，读方法不写数据，不保存配置状态。成员规则和默认成员放在上层的 Channel 服务里。

## 旧数据

不兼容旧数据，不做迁移。新实现使用新的存储（现在是 [Studio 存储](storage.md) 里的 Channel 表），启动时不读取旧的 `channels.sqlite`；
旧 Channel、消息和绑定不再可见。发布说明里写明这一点。

## 需要调整的地方

| 模块 | 调整 |
|---|---|
| `plugins/channel` 存储 | 新表结构（不迁移旧数据）；抽出 `ChannelStore` 接口与 SQLite 实现；去掉 revision、`expectedRevision`、`channelGoalSchema` 必填的 goal/scope |
| `plugins/channel` 服务/插件 | 成员规则、principal 驱动的访问控制；`inputs` 改为 `run()`；去掉 `bot` 作者、`POST /channels/revisions`；`channel_read_context` 返回标题/说明/成员/消息；不再订阅 `dispatch.message` 的工具调用，也不记录执行、审批；Pet 公开消息按普通消息映射 |
| `GET /channels/executions`、`/channels/interrupts`、`POST /channels/execute` | 去掉；由显式 Host dispatch 入口执行；过程由本机 token 按 `channel_sessions` 读 Agent Session |
| `POST /channels` | 增加必填的 `pets: [...]`，创建时一起加入 |
| `plugins/channel` 显式派发输入 | `channel_task` 封装 schedule / trigger 的请求 |
| `plugins/scheduler`、`plugins/trigger` | 改调 `run()`，在自己的 delivery 记录里保存执行回执 |
| `plugins/studio-http` | 客户身份认证，向路由传 `principal`；全局路由要求 `scope='studio'` |
| `packages/studio` | 客户身份存储与 `clients` CLI；`channels` 命令增加成员管理 |
| `apps/studio-console` | 新建 Channel 只填标题和可选说明；去掉 Goal revision 和执行历史；成员管理；客户身份连接；`PetSessionView` 的入口从执行历史的 "View session" 改到成员列表里的 Pet 和 Pet 的消息上 |
| 默认 Pet 模板（executor、reviewer、wiki） | PET.md / CAPABILITY.md 去掉"核对最新目标与范围"；增加 `channel_task` 的说明 |
| 测试 | channel / scheduler / trigger / studio-http / studio-e2e / Console 浏览器测试；agent-evals 里用到 Channel 输入封装的地方 |
| 文档 | 实现后更新 `channel-addressing-and-execution.md`、`automation-plugins.md`、`http-plugin.md`、`docs/reference/api/studio.md`、`docs/studio/configuration.md`、`skills/studio/SKILL.md` |

按 PR 依次实现：Channel 侧（#958）、Studio 存储（#959）、Studio 客户身份。PR #956 不再继续，按本文重做。
