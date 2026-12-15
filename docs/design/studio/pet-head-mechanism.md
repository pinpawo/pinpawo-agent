# Pet Head：判断、派发与反馈

## 1. 结构和职责

![Channel Timeline、Pet Head、Dispatch 和 Agent Session 的关系](assets/pet-head-mechanism.svg)

- 每个在线 Pet 实例的 [Head](../../../packages/studio/src/host/petHead.ts) 订阅所属 Channel 的新消息。离线不补投，自己的消息和其他 Head 的自动回复不触发新判断。
- Head 通过 [Channel](../../../plugins/channel/src/channelPlugin.ts) 答复、提交输入或请求停止。Channel 核验身份和绑定。[提交与停止](pet-head-commands.md) 各自使用原有接口。Host 负责准入、审批与执行顺序。
- Head 另行订阅本 Pet 的 Dispatch 生命周期，仅在本 Channel 有可归属的人类审批等待时发出提醒。审批详情留在 Session。正式交付仍由 Channel 将执行产生的公开回复写入 Timeline。

### Timeline 预览

Head 直接答复和执行中的简短说明最多 500 个字素簇，给停止和提交结果留出空间。[Channel](../../../plugins/channel/src/channelService.ts) 按序保存 Agent 已完成的公开正文和附件。普通短回复没有额外模型调用。长回复和结构化 Markdown 在同一条记录中附带一个至多 500 个字素簇的[纯文本预览](../../../plugins/channel/src/channelReplyPreview.ts)（可选字段 `summary`）。旧客户端仍能读取原始 `body`。上下文、引用派发和其他 Pet 的判断都使用原文。

提交并发布 `channel.message.created` 后，作者的在线 Head 可以用自己的模型改进预览。请求只带公开正文，禁用工具和重试，最多输出 768 token。每个 Head 同时最多处理一条，不排队。正文超过 24,000 个 UTF-16 单元、已有请求、10 秒超时、实例退出、输出无效或写入失败时，保留初始预览。模型调用在数据库事务和订阅者的顺序处理链之外进行。

GFM 任务列表的初始预览按语法树保留 `[ ]` 和 `[x]`。模型可能返回省略勾选状态的文字，所以 Channel 对含任务列表的原文保留初始预览。

[存储层](../../../plugins/channel/src/store/kysely/store.ts) 核对原记录的标识、顺序、作者、外部引用和原始内容，匹配时只更新 `summary`。提交后的独立显示订阅只把 `channelId` 与 `messageId` 交给 [HTTP Plugin](http-plugin.md#get-events) 发送 `studio.presentation` 帧（类型 `channel.message.summary`）。它不进入 Channel 事件或 Studio 总线，Head、Trigger 和 Notice 都收不到。见[合成时序测试](../../../tests/studio-e2e/src/petHeadReplySummary.e2e.test.ts)和[自动化规则测试](../../../tests/studio-e2e/src/automationPlugins.e2e.test.ts)。

## 2. 普通消息的两阶段

每条消息使用一次无持久化的 Head Graph。收取消息时先取得当前绑定和对应的 [Dispatch 观察结果](../../../packages/studio/src/dispatch/dispatchExecution.ts)，固定本次可控制的目标。

1. **相关性判断。** 规范 `@Pet` 直接通过。否则模型只看到角色和公开 Channel 上下文，包括最近十条和显式引用。它调用 `pet_head_ignore` 或 `pet_head_handle_message`，看不到执行事实和 Session 内容。
2. **响应判断。** 模型分别看到当前执行、尚未开始且可被替换的输入来源和近期结果。近期记录在内存中最多保留十项。必要时补读当前执行在窗口外的公开源消息。需要核实更多历史或其他证据时，可把明确的工作请求交给 Agent。模型可以答复、提交、停止或保持沉默。

第二阶段的系统提示只负责说明判断时考虑哪些情境。具体工具的选择条件、入参和效果由工具说明负责。

`pet_head_read_session` 最多单独调用一次。有公开来源和请求身份时，Head 才读取绑定 Session 的活动状态。它核对 Session、请求、Dispatch、Channel 和公开来源。无法确认时只使用已有的派发事实。[Session Plan](../../../services/host/src/conversation/currentPlanProjection.ts) 可能跨执行保留，没有可验证的所属请求，因此不提供给模型。Session 对话和工具输出也不会进入 Head。

```mermaid
sequenceDiagram
    participant C as Channel Timeline
    participant H as Pet Head
    participant M as Head 模型
    participant D as Dispatch
    participant S as Agent Session
    C->>H: 已提交的消息
    H->>D: 观察当前绑定的执行和输入
    opt 无规范 @
        H->>M: 只传公开上下文，判断相关性
        M-->>H: ignore 或 handle_message
    end
    Note over H: 无关则结束
    H->>M: 原消息、公开上下文和分开的执行事实
    opt 需要活动证据
        M-->>H: read_session()
        H->>S: 只读一次绑定 Session
        H->>D: 核对观察到的执行身份
        H->>M: 可归属的活动状态或无可用证据
    end
    M-->>H: 独立选择 stop_work、submit_work、respond
    opt 明确停止
        H->>D: 经 Channel 请求停止观察到的执行
    end
    opt 独立新工作
        H->>D: 经 Channel 提交，可指定接纳时替换未启动的输入
    end
    opt 有回复或需报告操作结果
        H->>C: 答复原消息
    end
```

### 直接回复审批提醒

有审批权限的原请求人可以先在 Session 确认具体操作，再直接回复 Head 的提醒。Studio 在同一个 Channel 和 Pet 上绑定原来的等待；模型只判断回复表达了一次性允许、拒绝，还是尚未决定，不按关键词分流。普通聊天里的「允许」不会提交审批。

Head 仅在这个上下文提供 `pet_head_review`。它不参与普通的提交和停止，也不改变这些输入。Studio 继续使用原有的 Dispatch 审批入口，Host 恢复原执行。多个审批项、长期授权或需要输入参数时仍使用 Session 界面。频道消息和模型输入不暴露审批详情、会话标识或内部审批标识。

## 3. 场景与边界

| 用户消息 | 处理 |
| --- | --- |
| 「A 做到哪了？」 | 只按 A 的来源报告事实。区分尚未开始、已被替换、执行中、等待审批和执行结束。无法归属时说明未知，不引用其他工作的进度。 |
| 「A 到哪了？另外做 B。」 | 答复 A 的已知进度，独立提交 B。接纳不代表 B 已开始。 |
| 「先做这件。」 | 当前执行继续。`replacePending` 在新请求获接纳时替换该 Pet 尚未开始的 Studio 输入。 |
| 「停下 A，告诉我做到哪了。」 | 核验并请求停止 A，附上可验证的进度，不提交新输入。 |
| 「停下 A。另外做 B。」 | 分别请求停止 A 和提交 B。停止目标即使失效，也不会改停其他执行。 |
| 「导出退款表。旧的核对停掉。退款表只含四月，不含五月。」 | 请求停止旧核对。提交「导出退款表。」和「退款表只含四月，不含五月。」两段原文。 |
| 「确定 A 停了才能做 B。」 | 未证实停止时不提交 B，也不承诺稍后执行。 |
| 「如果 A 失败才做 B。」 | A 的结果不明时只答复或澄清。 |
| 「你是分析员吗？」 | 直接回复。 |

执行结束、目标达成和公开消息送达分别需要相应证据。不能根据输入消失推断其中任何一项。
