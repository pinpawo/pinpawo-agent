# Studio 配置

[English](../../studio/configuration.md)

一个 workdir 的配置位于 `.pinpawo/studio.json`，Pet 定义文件位于
`.pinpawo/pets/<definitionId>.json`，每份定义的 Capability 目录约定为
`.pinpawo/pets/<definitionId>/capabilities/<name>/CAPABILITY.md`。Pet 还可以在
`.pinpawo/pets/<definitionId>/PET.md` 中定义跨 Capability 保持一致的工作方式。

默认模板统一维护 Issuer、Executor、Reviewer、Tester 和 Wiki，并在 `definitions` 中加载这些
定义。JSON 沿用 `pets/<definitionId>.json`，PET.md 和专用 Capability 放在相应定义目录中。
Issuer 的默认能力为 `studio_issue`，保留 files、shell、web、git、github 和 channel 工具。
Tester 用 `studio_test` 整理产品验收用例和实测证据。它通过 `sharedCapabilities`
为自己的 Pet 定义选择 Host 提供的可选 `browser` Capability，不影响其他角色。
浏览器实测需要用户未禁用 Browser、
[Chrome 桥接已连接](../../guides/browser-bridge.md)，并遵守原有 Host 审核与浏览器来源授权。
浏览器不可用时仍可整理用例和说明阻塞。
`init` 只安装定义，不创建 Pet 实例；Host 启动时加载定义也不会自动新增实例。
Host 运行后，先创建只有人类创建者的 Channel，再使用本地 Host token 创建实例：

```sh
pinpawo-studio channels create --title "Project"
# 用返回的 channel.channelId 替换 CHANNEL_ID。
pinpawo-studio pets definitions
pinpawo-studio pets create issuer --definition issuer --name Issuer --channel CHANNEL_ID
```

定义可复用，每个实例只有一个不可变的 owner `channelId`，存活实例自动投影为该 Channel
的 Pet 成员，不能把实例加入其他 Channel。

Close 是临时关闭；Reopen 恢复同一 `petId`、owner Channel、session 和凭证。
Remove（包括移除 Channel 的 Pet 成员）是永久移除，不能恢复或复用该 id。
对 resident 实例，两种操作都需明确确认停止当前工作、取消尚未开始的输入。
后端等待业务工作实际停止后，才写入各自的 `closedAt` 或 `removedAt`，无需再点一次移除。
停止失败或结果不明时不报告最终操作成功；待审批内容不会被自动回答或恢复。
两种操作都保留身份和历史。正常重启 Studio 只恢复未关闭且未移除的实例。
本地 authority 可用 `pets records` 查看保留记录；关闭实例的 session 检查入口仍留待后续实现。
普通 client key 可以管理有权限的 Channel 人类成员或移除 Pet，但不能读取定义或创建实例。
完整接口见 [Pet lifecycle API](../../reference/api/studio.md#pet-instances)。

本次 ownership schema 仅支持新数据库或没有 Pet 记录的旧数据库。若旧 `studio_pets`
表已有记录，迁移会在修改 ownership schema 或写入本次迁移历史前拒绝；原版本仍可读取
同一数据库。目前没有原地 ownership 升级：该 Studio 继续使用原版本，或使用独立的新数据库。
保留凭证、session 和历史，不要为绕过拒绝而删除或重置它们。
详见[完整配置指引](../../studio/configuration.md#pet-instance-setup)。

已有工作区需保留定制后补充定义、合并 `definitions` 并重启 Host，不会因初始化自动升级，
也不会自动获得 Issue 写权限或创建定时巡检。
添加 Tester 时，将模板的 `pets/tester.json` 和 `pets/tester/` 复制到 `.pinpawo/pets/`，
确认共享的 `channel_context` 已存在，再将 `"tester"` 加入 `.pinpawo/studio.json` 的
`definitions`。重启后在目标 Channel 创建 Tester 实例。

```json
{
  "studioId": "content-studio",
  "definitions": ["writer", "reviewer"],
  "plugins": [
    { "id": "@pinpawo-plugin/studio-http", "options": { "port": 3211 } },
    { "id": "@pinpawo-plugin/channel" }
  ]
}
```

Pet 配置至少包含 `definitionId` 和 `name`，可选 `modelProfileId`、
`defaultCapabilityName` 和 `sharedCapabilities`。默认候选必须来自该 Pet 的私有能力目录
或显式选中的共享定义；完整文档仍通过 Capability 搜索披露，不绕过工具绑定。
旧 `petId`、`capabilities` 字段不再使用。

共享 Capability 统一放在 `.pinpawo/capabilities/<目录>/CAPABILITY.md`，Pet JSON 按
文档 frontmatter 的 `name` 引用，例如：

```json
{
  "definitionId": "reviewer",
  "name": "Reviewer",
  "defaultCapabilityName": "studio_review",
  "sharedCapabilities": ["channel_context"]
}
```

省略或留空表示不加载共享能力；私有目录仍照常加载。Studio Host 通过现有
HostCapabilityCatalog 装配两类来源，缺失引用、同名冲突和覆盖 Host general 都明确失败。
共享目录有引用时严格加载验证一次，再按名称选择；没有引用时不扫描。自定义 petsDir
时，共享目录是其同级 capabilities/。这是 Studio 的装配配置，独立 Chat 沿用其 Host catalog。
定义及引用修改后重启 Host；Toolkits 仍由 CAPABILITY.md 的 uses 指定。

旧 `personality`、`species`、`stage` 字段会报错，并提示将其内容迁移到 `PET.md`。
`serverBinding` 也已移除，因为当前没有云端 Pet 同步消费方。默认 Pet Profile Toolkit
及云端 memory/history 注入接口已删除；会话历史仍由 session checkpoint 管理。
原 `role` 与 `serviceSummary` 字段已移除——从未有消费方读取它们。

`PET.md` 是这个 Pet 的根文档，定位与 agent 使用的 `AGENTS.md` 或 `CLAUDE.md`
一致。它定义 Pet 的身份、职责、工作原则、边界和长期约定，并完整应用于该 Pet 的直接
Chat 回复、Run Supervisor、Capability 执行和最终 Answer。可执行职责与 Toolkit 依赖
仍属于 `CAPABILITY.md`，机器配置属于 Pet JSON，项目自身的开发规则属于 `AGENTS.md`。
Studio 按 Pet 从 `.pinpawo/pets/<definitionId>/PET.md` 定位该文档；普通的单 Pet Chat Host
则从 `<workdir>/PET.md` 定位同一个文档契约。agent 接收的是 `PetDocument`，不解释这两种
文件系统约定。
Studio Host 启动时读取一次 `PET.md`，修改后需要重启 Host 才会生效。该文档作为模型的
根上下文载入；实际工具与 Capability 仍由编译后的 registry 提供，框架生命周期与安全
契约保持权威。

standalone CLI 把 Plugin id 作为已安装 package 名交给 `StudioPluginResolver`，package
通过 `createStudioPlugin()` 创建 Plugin。Studio core 不扫描或静态 import 具体 Plugin；
嵌入方仍可替换 resolver。安装完整入口 `@pinpawo/studio` 会自动安装六个基础 Plugin；
其他配置的 Plugin 仍需预先安装。核心包为 `@pinpawo/studio-core`，启动过程不会联网下载。
Plugin 提供 Toolkit 和作用域内上下文，不注册或自动添加 Capability；能力由 Host 显式
选择和装配，执行、工具绑定与审核继续由 Agent 负责。

`storage` 决定 Plugin 数据放在哪里，省略时是 workdir 下的 `.pinpawo/studio/studio.sqlite`。
改用 Postgres 时写 `{ "kind": "postgres", "urlEnv": "PINPAWO_STUDIO_DATABASE_URL" }`（连接串放在环境变量里）
或 `{ "kind": "postgres", "url": "postgres://…" }`。每个 Plugin 在这个库里有自己的表和迁移历史，
详见 [Studio 存储](../../design/studio/storage.md)。

Studio 只登记 Pet 的稳定 id、公开名称和 `PetDispatchPort`。Agent 私有字段、
Capability inventory、Agent Session 与 checkpoint 都不进入 Studio 注册表。

当前 Channel 寻址、Reply 默认与可信来源见[统一设计入口](../../design/studio/channel-addressing-and-execution.md)。
Channel Plugin 自动向本 Channel 的可信运行注入公共说明、标题/介绍和可选公告，
默认模板另外维护一份共享 channel_context Capability，由各默认 Pet 的 JSON 分别显式引用，
按需独立分析消息后把总结返回主 Pet。
PET.md 只定义自身职责和边界，团队分工由公告说明。公告只允许 Studio authority 编辑，
修改影响后续运行，不改变正在执行或待审批运行的快照，也不追加到对话消息历史。
既有工作区不自动迁移。保留定制后集中共享定义，移除迁移 Pet 的同名私有副本并添加引用；
保留私有定义时则不添加同名共享引用。两者同时存在会报冲突。Pet 或 Capability 文件编辑后重启生效。

每个在线 Pet 的 [Head](../../design/studio/pet-head-mechanism.md) 独立判断新消息。规范 @ 确定相关性，不保证执行。
Head 在判断前固定观察到的执行，相关性模型只看角色和公开上下文。询问进度时，
Head 只报告有来源的事实。Session Plan 缺少所属请求信息，不能据此说明某次执行的进度。

Host 每次只运行一项工作，按可执行性选择输入。首次绑定 Session 仍要求空闲。
明确要求优先时，新输入获接纳后会替换该 Pet 尚未开始的 Studio 输入，当前执行继续。
明确要求停止时，只针对观察到的执行，获接纳时清除该 Pet 尚未开始的 Studio 输入。
同一消息中的独立新请求另行提交。接纳不保证执行时间，条件未核实的工作不提交。
详见[提交与停止](../../design/studio/pet-head-commands.md)。显式 Host dispatch、schedule 和 trigger 入口仍可使用。

## 旧 Kanban 工作区迁移

Kanban Plugin、API、工具和默认任务分配／任务完成后 Wiki 自动更新规则已退役。
新模板启用现有 Channel，不再包含 Planner；Executor/Reviewer 返回结果与证据，
Wiki 由明确请求更新。通用 Trigger、Knowledge 和直接 Pet 请求继续可用。

启动和 `init` 不自动改写既有文件。完整步骤只维护在
[迁移指引](../../studio/configuration.md#retired-kanban-workdirs)，按该指引更新配置与能力，
保留项目约定、历史 `.pinpawo/kanban/`、快照、任务历史、Wiki 和其他用户数据。
调用结束不等于目标验收，不自动触发 Wiki。
