# Pet Head：判断、派发与反馈

## 1. 结构和职责

![Channel Timeline、Pet Head、Dispatch 和 Agent Session 的关系](assets/pet-head-mechanism.svg)

- **Channel Timeline → EventBus → Head。** Head 跟随 Pet 实例，订阅自己的 Channel。离线不补投，自己的消息和其他 Head 的自动回复不触发新判断。
- **Head → Studio Dispatch → Host Dispatch Coordinator。** Head 只判断是否提交明确请求的工作，包括继续或修改。Channel 校验成员和绑定，交付原消息、附件和一层明确引用。Coordinator 负责接纳、FIFO 和 Stop 等待；Head 不复制队列规则。
- **Dispatch Coordinator → `readExecution` → Head。** 协调器提供本 Pet、当前 Channel 和绑定 Session 的执行事实。Head 不另行订阅派发生命周期，也不在 Dispatch 中读取 Agent Session。

## 2. 两阶段

1. **相关性判断。** 规范 `@Pet` 直接通过；其他消息由模型调用 `pet_head_ignore` 或 `pet_head_handle_message`。忽略时结束，不读 Session。
2. **派发判断。** 先取得协调器的基础派发事实；模型可以直接调用 `pet_head_respond`，也可以先调用一次 `pet_head_read_session` 补充进度。读取结果只写入本次 Graph，随后模型调用 `pet_head_respond`，由工具实际提交或回复。回复和提交不是互斥分支。用户需要查明的事实超出当前上下文时，由 Agent 用已配置的能力取证，例如回查较早的 Channel 消息。Head 不把自己的可见范围当成 Agent 的能力范围，也不把历史加入派发包。模型不改写原任务，不根据忙闲决定是否允许提交。

`readExecution` 是运行时准备上下文的只读入口，不增加模型工具。当前执行、队列和最多十项近期生命周期不受聊天窗口限制。原消息 ID 标注来源，不用来匹配或过滤任务；当前执行的原消息不在窗口里时，只补读这条公开消息。存在当前执行且模型需要更多进度证据时，`pet_head_read_session` 最多取一次已绑定 Session 的现有快照，只提供执行状态和可选的已记录 Plan。这个快照和 Dispatch 事实独立，不把 Plan 和任何一条派发绑定。不读取 Session 消息给模型。快照不可用时仍可报告已知状态和提交明确请求的工作。完成必须有真实生命周期事件，不从队列消失推断；重启后不重建历史。正式交付仍经原有 Channel 桥接。

```mermaid
sequenceDiagram
    participant C as Channel Timeline
    participant H as Pet Head
    participant M as Head 模型
    participant D as Dispatch Coordinator
    participant S as Agent Session
    C->>H: 提交后的消息
    opt 无规范 @
        H->>M: 只判断相关性
        M-->>H: 调用 ignore 或 handle_message
    end
    Note over H: 无关则结束
    H->>D: 一次读取当前绑定的执行快照
    D-->>H: 当前执行、排队和近期结果
    H->>M: 原消息、公开上下文和基础派发事实
    opt 当前有执行，且模型需要更多进度证据
        M-->>H: read_session()
        H->>S: 读一次绑定 Session 快照
        S-->>H: 快照状态及可选的已记录 Plan
        H->>M: 本次 Graph 的上下文 + 一次快照结果
    end
    M-->>H: respond(shouldDispatch, reply)
    opt 用户明确请求执行
        H->>D: 经 Channel 提交原消息
        D-->>H: 接纳或异常；Stop 期间静默等待
    end
    opt 有回复或派发异常
        H->>C: 回复原消息；异常不抹掉已有状态答复
    end
```

## 3. 场景与边界

| 用户消息 | 处理 |
| --- | --- |
| 「A 做到哪了？」 | 只按事实回答。A 排队不说成在跑，已完成不读取新任务的 Plan。 |
| 「A 到哪了？另外做 B。」 | 同一个响应工具完成回复和提交；不要求把每个指代绑定到独立任务。B 未接纳时不声称已排队。 |
| 「如果 A 没做完就换 B。」 | 不是普通独立派发；不把未知当失败，本次不接入 Stop 或替换工具。 |
| 「你是分析员吗？」 | 直接回复，不因当前有工作而被替换为进度。 |

每条消息调用一次不持久化的 Head Graph。正式提及作为输入直接进入第二阶段；否则第一阶段的 `pet_head_ignore` 结束流程，`pet_head_handle_message` 通过 LangGraph 跳到第二阶段。第二阶段的 `pet_head_read_session` 和 `pet_head_respond` 分别读取与处理，由 LangGraph 执行工具。两个阶段统一使用 Function Calling，不回退到 JSON mode。系统规则和角色前置；Channel 历史保留最近十条和显式引用。不加模型重判、额外回复生成或队列控制。首次 Session 注册仍由 Host 的 idle-only 规则接纳。

## 4. Timeline 上的 Pet 消息

Timeline 上是简短的普通消息，可以带附件或引用正式回复。临时回复、进度、直接答复和最终摘要都以 500 个可见字符（Unicode 字素簇）为上限，不是目标长度。Head 的确认通常只有一句；派发异常时要给真实状态留出位置。人类消息不受此规则限制。

- 普通短回复直接交付，不再请求模型。短 Markdown 可以直接提取正文，代码或表格等没有普通文字的结果、长篇内容则交给当前 Pet 的 Head 总结。只传本条已完成的公开正文，不带工具、历史或附件内容。不会触发新派发，不影响流式输出。Head 自己的直接答复、临时消息和审批提醒不重复调用模型。
- 一条消息只保存一次。`body` 保留正式回复的完整 Markdown；`summaryText` 是可选的纯文本展示。附件、提及、引用、全文阅读和后续 Pet 上下文继续使用原文。模型超时（8 秒）、输出不符合展示格式、失败或不可用时，以短摘录或中性的全文入口兜底，不声称执行成功。
- 关闭 Head 会取消摘要；已经接收的执行结果仍保留。对同一 Channel 的执行结果保序，等待模型时不持有数据库事务，也不阻塞其他 Channel。
