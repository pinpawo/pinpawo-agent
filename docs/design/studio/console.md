# Studio Console

状态：当前实现设计，2026-12-22。

Console 是独立纯前端，消费 HTTP Plugin 和领域 Plugin API，不是 Plugin，也不访问
Studio core、Agent、checkpoint、hook 或 SQLite。连接地址与 Bearer 是运行时输入。
固定页面没有动态前端 Plugin 系统；缺少某领域 Plugin 时该页显示 unavailable。

| 页面/操作 | API 与范围 |
|---|---|
| Channel（默认页） | `/channels/*`；成员与消息模型见 [Channel 模型](channel-model.md)，寻址语义见 [Channel 设计](channel-addressing-and-execution.md)。 |
| 直接 Pet 请求 | `/pets`、`/dispatch`、`/dispatch/queues`；只对自身 HTTP 失败请求创建新的 retry dispatch。 |
| Scheduler | `/scheduler`、`/scheduler/events`；新建、编辑、复制及取消一次性计划。 |
| Notice | `/notices`；读取持久通知，不控制运行。 |
| Trigger | `/triggers`、`/triggers/events`；预览、保存、暂停规则，查看配置与投递历史。 |
| Knowledge | Project Files 的 `/knowledge*` 只读项目 Wiki；默认展示 `PROJECT.md`，渲染 Markdown，支持目录、Wiki 内链接与锚点导航和显式刷新，不提供编辑或图索引。 |

## Channel 自动化

持有 Studio 权限的用户可以从 Channel 标题栏或 Pet 成员打开 Automations。入口固定当前 Channel，
优先使用显式选中的 Pet 或唯一可用的 Pet。更换目标或成员失效时，重新确认选择。
Scheduler 与 Trigger 导航进入同一界面的对应标签。概览和 Activity 复用同一组记录。

一次性计划按本地时间编辑，提交带时区的确定时刻。保持时间不变时保留原始 UTC 时刻。
重复提交保护覆盖写入和回读，过期版本不会覆盖较新的计划。触发器保存前预览来源、目标和实际发送的指令。
配置规则为只读。详见 [自动化插件](automation-plugins.md)。

每个插件从 `max(0, lastEventSequence - 200)` 读取最近事件，再按 Channel 过滤。
接纳凭据、生命周期与 Channel 写入分别显示。实时证据缺失时保留未知状态。
确认失败的投递可重试，已接纳的投递需要明确确认后另行投递，结果未知时不提供重试。

## Channel 布局与交互

页面导航是最左侧 56px 图标栏（移动端 48px）：顶部是 PinPawo 标志（`assets/brand` 白色 24px 版），每个页面一个图标，悬停或聚焦显示名称；底部是连接按钮，带状态点。连接状态文字在底部状态栏。
左侧 260px 列表、中间独立滚动消息与固定 composer、右侧可折叠 340px 成员与详情面板。
消息时间线与 composer 限宽约 820px 居中，宽屏不横铺。
字号统一用 `styles.css` `:root` 的档位变量（`--text-xs` 12px 到 `--text-title` 20px，正文 `--text-body` 15px），
最小 12px；界面标签用普通无衬线字体和句首大写，等宽字体只用于代码、id 和键位。
新建 Channel 填标题、可选说明，并显式勾选加入的 Pet；面板里可增删成员（Pet 或人的 id）。
输入框用 Tiptap（Mention 扩展）：键入 `@` 在光标处弹出当前成员列表，选中后成为行内 mention，
发送时序列化为 `[@label](participant:id)`；手打的 `@text` 不寻址。Enter 发送，Shift+Enter 换行，
输入法组字时 Enter 不发送。消息里正文已有的 @ 只显示一次，只有正文没写出的 `mentions` 单独列在正文上方。
低于 1101px 时 Activity 为 modal drawer，低于 701px 时列表也为 drawer。
抽屉和创建弹窗限制键盘焦点，Escape/背景关闭，关闭后恢复触发控件焦点。

正文完整显示；宽代码在块内滚动。普通连续笔记可视觉分组，引用保留独立边界。
每条消息保留稳定 ID，引用只展示一层摘要并定位原文。技术身份放在展开详情和复制操作。
Channel 标题栏向本地 Studio 身份提供 Wiki 入口，打开相同的项目 Knowledge 页面；Channel-only client 不提供该入口。
Channel 只显示成员的公开消息；工具调用和运行过程不在 Channel 里显示。
登记 label 用于显示，同名选择器携带身份，移除作者标明历史身份。

Reply 支持预选、改选和清除。在线 Head 独立判断消息，@ 不保证启动 Pet。
本机 Studio 身份可查看各 Pet 的当前状态和所选来源。Channel 不展示尚未开始的输入数量或列表。
运行中的成员由 Channel 的 working 状态标识。
未发送草稿不保存；重复提交保护只防本次表单并发提交，不承诺网络重试恰好一次。
阅读旧消息时 SSE 不移动阅读位置；切换全局页保留位置，切换 Channel/Host 清除草稿、
引用与目标。拒绝提交保留草稿，不自动重试。

## 连接与观察

每个 Host/credential 只有一个 SSE 连接；刷新与 POST 不重建它。
先建立观察再允许提交，订阅后刷新领域 snapshot/history；瞬时失败有限退避重连，
鉴权失败要求更正凭证。token 保存在浏览器 session，不写入 URL。
Console 用本机 Host token 连接（它要用 `/events`、`/pets` 和 Pet session），在 Channel 里是 `human:local`。
只有 Channel 路由的客户 key 目前不能用 Console。添加 human 成员时填的是已登记的 Studio 客户 id。

SSE 是 live-only，断线后重读各领域自己的持久事实，不用事件流重建历史。
Channel 完整读取消息分页和 session 绑定。completed 不代表业务验收。
直接 dispatch 的 receipt 只证明接纳。活动记录收到 `dispatch.superseded` 就标明输入已被替换。
断线、迟到的接纳回执或初始生命周期事件都不会恢复该输入。

Console 不接管独占 TUI WebSocket，也不转发原生 Host 命令。成员列表里的 Pet 和 Pet 发的消息都有 “View session” 入口（#923）：
按 `GET /channels/sessions` 给出的 `petId + sessionId` 打开只读阅读视图，首帧是
Host 权威 snapshot，之后只收该 session 的事件；打开、关闭、重连都不切换 active session。
视图只通过 `POST /dispatch` 回答当前 Dispatch 的审批（`kind: "review"`，服务端 view/options、
`defer/immediate` 批量语义）。收到 `202` 后按同一 requestId 关联 `run.started` 或错误。结果不明时
重读 snapshot，不自动重发。断线期间保留已读内容、禁用审批。
Agent Session HTTP 工具是独立操作入口，见 [API](../../reference/api/studio.md#host-agent-session-http)。

## 验证与迁移

启动与验证命令集中在 [应用 README](../../../apps/studio-console/README.md)。
确定性浏览器覆盖长正文、默认 Reply、Pet 活动、失败/断线/重启与 1440/900/390/320px，
不替代真实模型验收；按 head 的运行记录见 [#904](https://github.com/pinpawo/pinpawo-agent/pull/904)。

Kanban 专属页/API/消费者已退役；迁移只按[配置步骤](../../studio/configuration.md#retired-kanban-workdirs)
手动操作，不清理用户数据。早期 Console 观察修复与阶段说明见[历史记录](../../history/studio/channel-evolution.md)。
