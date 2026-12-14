# Pet Head 的提交与停止（设计草案）

[Pet Head](pet-head-mechanism.md) 分别判断两个问题。用户明确要停止哪次执行？用户现在授权提交哪些新工作？同一条消息可以给出两个独立指令。

## 提交

- `pet_head_respond` 可以答复，也可以通过普通 Dispatch 提交。首次注册 Channel Session 仍要求空闲。已绑定的 Session 使用现有接纳规则。接纳只证明收到输入，不能据此断言开始时间、完成或交付。
- 人类明确要求「先做这件」时，Head 才设置 `priority: true`。[Studio](../../../packages/studio/src/dispatch/dispatchQueue.ts) 接纳优先输入时，原子地替换该 Pet 所有 Session 和 scope 下尚未开始的 Studio 输入，包括尚未启动的选中项和此前的优先输入。未获接纳时保留旧输入。
- 每个被替换的输入按原 Dispatch 身份产生一次 `superseded` 事件。原 Channel 消息保留，输入不补做，也不合并到新请求。当前执行、原生 Host 操作和其他 Pet 不受影响。
- [Host 协调器](../../../services/host/src/host/residentPetCoordinator.ts) 持有唯一执行槽，选择第一个可执行的输入。异步检查后还会核对候选输入是否仍然有效。优先输入不能绕过审批，其他可执行的输入可以先运行。

## 停止

- 人类明确要求停止当前执行时，Head 使用 `pet_head_stop_work`。相关性判断之前就固定 Channel 绑定、Dispatch 和来源。已有公开来源时模型必须给出对应消息 ID。没有来源消息的 Scheduler 或 Trigger 执行可省略该字段。模型不能指定 Session、Dispatch 或 Host 请求 ID。
- [Channel](../../../plugins/channel/src/channelPlugin.ts) 核验人类成员及客户端有效性、Pet 成员身份和绑定。同一条消息至多控制一个 Pet 的停止。提及、回复和优先级都不会自动触发停止。
- [Studio 的停止入口](../../../packages/studio/src/dispatch/studioPetHost.ts) 只接收观察到的目标和取消信号。它通过 Dispatch、Session 和 scope 定位当前 Host 请求。正在运行的审批答复有自己的 Dispatch 身份，原来等待审批的 Dispatch 不能代替它。
- Host 接受停止时，清除该 Pet 已有的未启动 Studio 输入。过期目标不会导致清除或改停后来的执行。Host 负责中断与结算。Studio 依据原停止接口的结果反馈，不检查审批消费或 checkpoint。

## 同一条消息有多个要求时

模型可以各调用一次停止工具和响应工具。[Head](../../../packages/studio/src/host/petHead.ts) 校验全部调用后依次调用普通接口。为避免清除刚提交的输入，停止请求先发出。独立提交不以停止成功为条件。两个结果分别反馈，通知写入失败也不重发命令。

若有独立新工作，`independentInput` 必须是包含完整约束的原文片段。Channel 从已保存的消息核对片段，标记 `excerpt: true`，保留来源、附件和一层引用。停止指令不交给 Agent 重新执行。只有在明确条件成立后才能提交的工作，条件尚未核实时应说明或澄清，不建立延迟执行规则。具体例子见[场景与边界](pet-head-mechanism.md#3-场景与边界)。

## 验证

- [确定性 Channel 场景](../../../tests/studio-e2e/src/scenarios/petHeadTimeline.test.ts) 通过 Console 使用的消息接口分别验证只停、两个独立调用，以及 A 运行时普通 B、优先 C 和优先 D 的替换。A 正常完成后只执行 D 一次。
- [Head 测试](../../../packages/studio/src/host/petHead.test.ts) 覆盖目标变化、来源校验、条件未满足、反馈失败和会话进度归属。[Resident 测试](../../../packages/studio/src/dispatch/residentPetHost.test.ts) 验证精确停止和 Host 的执行顺序。
- 可选模型评测 `eval:head-stop` 分开记录停止和提交意图。`eval:head-handoff` 使用实际 Head 工具和合成事实，分别评分相关性、动作、公开来源及模拟的停止准入。两种评测均不向真实 Pet 派发。脚本化场景不能衡量真实模型理解条件和指代的准确率。
