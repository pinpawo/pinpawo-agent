# Design Records

These documents record active proposals, implementation choices, and rationale.
Check the status on each page. Drafts describe proposals; accepted records
preserve decisions. Some accepted and implemented contracts, such as Resident
Pet Host ports and Channel, retain their existing paths here. Use their explicit
status and implementation sources; a directory name alone does not establish authority.
See [Reference](../reference/index.md) for the current public reading path.

## Cross-cutting architecture

- [Host / Agent / Capability / Toolkit domain relationships](host-agent-capability-toolkit.md) —
  accepted ownership and assembly constraints tracked by issue #645

## Agent runtime

- [Supervisor 双队列与单项委派](agent-runtime/supervisor-dual-queue.md) — 已合入的 Supervisor 契约与 Entry 单项路由提案
- [Root、Supervisor 与 Capability 的状态与交接](agent-runtime/run-scoped-supervisor-session.md) —
  当前状态边界、工具消息交接与恢复设计
- [Capability routing manifest](agent-runtime/capability-routing-manifest.md) —
  draft vocabulary bridge for progressive Capability discovery
- [Session Artifacts](agent-runtime/session-artifacts.md) — draft：第一阶段的显式发布、交付物引用与按需下载；
  交付物随回复到达 Channel，artifacts Toolkit 管存储，Host 提供 local / COS adapter
- [Review and interrupt semantics](agent-runtime/review.md) — 工具审核策略、执行与恢复
- [Toolkit 执行状态](toolkits/execution-state.md) — draft：Toolkit 声明原生 state schema，
  Capability 按 `uses` 装配子代理执行状态
- Capability / Toolkit 的组合规则见[公共契约](../reference/extensions/capability-toolkit.md)。

## Local host and interfaces

- [Host architecture refactor](host/architecture-refactor.md),
  [process runtime](host/process-runtime.md),
  [workspace runtime configuration](host/workspace-runtime-config.md), and
  [app chat UI](host/app-chat-runtime-ui.md)
- [Tool operation summary 与 block kind](host/operation-summary.md) — draft：
  toolkit `summarize`、通用展示 block，以及新增 block kind 的固定流程
- [TUI textarea](tui/textarea.md); earlier [timeline design](tui/agent-timeline.md)
  and [OpenTUI capability matrix](tui/v2-capability-matrix.md) are historical records
- [Browser Toolkit package](toolkits/browser-package.md)
- [Resident Pet Host ports](agent-runtime/resident-pet-host-ports.md) — canonical
  host boundary for resident runtime, Agent Session interaction, and
  conversation-priority dispatch coordination
- [Studio Independent Host runtime](studio/independent-host-runtime.md) — Studio
  process, dispatch mapping, Plugin boundary, persistence, and lifecycle
- [Pending interrupt in Chat](host/pending-interrupt-chat.md) — historical draft
  for PR #682; current wire and review contracts are linked from the page

## Studio applications and Plugins

- [Pet Head：Judgment / Execution / Feedback](studio/pet-head-mechanism.md) — draft：Head 工具往返、派发与反馈边界
- [Channel 图片输入](studio/channel-image-input.md) — Timeline 保存结构化附件；Head 可将附件传入派发，Host 图片输入准入独立
- [Channel 协作提示词](studio/channel-collaboration-prompt.md) — draft for Channel-scoped collaboration context and Pet invocation isolation
- [Channel 模型](studio/channel-model.md) — Channel、成员、消息与存储规则；
  [寻址、执行与状态](studio/channel-addressing-and-execution.md) — 寻址、固定 session、
  可信来源、公开回复与 live 事件；[Channel 路由](studio/channel-routing.md) — 已退役；
  在线实例的 Head 独立订阅所属 Channel，判断忽略、回复或请求 Host dispatch。
  阶段原文见 [Channel 历史](../history/studio/channel-evolution.md)
- [Studio Console](studio/console.md) — independent pure frontend for fixed Studio,
  Channel, Scheduler, Notice, Trigger, and Knowledge APIs
- [Studio HTTP Plugin](studio/http-plugin.md) — one HTTP control-plane container
  for dispatch, events, and Plugin routes
- [Studio automation Plugins](studio/automation-plugins.md) — durable Scheduler and
  Trigger domain/API boundaries
- [Studio 存储](studio/storage.md) — Plugin 共用的 SQLite / Postgres 数据库（Kysely）、
  按 Plugin 的迁移和异步 Store 接口
- [Pet 凭据](studio/pet-credentials.md) — 每个 Pet 实例自己的加密环境变量，
  注入它的 shell / git / gh 命令

## Historical Kanban designs

The retired records remain at their referenced paths. Find them in the
[history catalog](../history/index.md#artifacts-studio-and-tui).

Completed or superseded work belongs in [history/](../history/index.md).
