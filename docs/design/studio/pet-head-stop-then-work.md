# Pet Head 的工作优先级与停止（设计草案）

## 范围

用户在 Channel 里说「先做这件」时，Pet Head 根据上下文判断用户是否明确要求优先。排队状态只说明当前有哪些输入在等待执行，不承诺逐项完成。Studio 接纳优先请求后，当前执行继续，新的输入取代该 Pet 所有待处理的 Studio 输入。只有用户明确要求停止时，才走停止或停后转做流程。Studio HTTP 路由和独立 Host/TUI 的行为保持不变。

## 责任分界

1. **Pet Head** 用 `pet_head_respond` 决定答复和派发。提交时，`priority: true` 表达用户明确要求先做，省略或为假时普通追加。停止单独使用 `pet_head_stop_work`。模型不传 Dispatch ID 或 Session ID。@、回复和引用只提供语境，不决定优先级或停止。
2. **Channel** 从已提交的原消息、引用和附件构建工作输入。首次注册 Session 仍要求空闲。对已绑定 Session 的优先指令和停止指令，Channel 核对人类发送者的成员身份、客户端有效性、Pet 成员身份及绑定。其他 Pet 的消息只能普通提交。
3. **Studio 协调器** 根据接纳时的队列确定该 Pet 要替换的 Studio 输入。只有停止时才核对观察到的活跃 Dispatch、Channel scope 和绑定 Session，定位确切的 Host 请求。
4. **Host** 持有唯一执行槽和队列，按不透明 token 排序，逐项检查可执行性。审批校验、恢复、中断与结算仍由 Host 处理。等待审批的 Session 不能靠优先或停止指令绕过审批。

## 工作顺序

- 普通输入按接纳顺序追加。[Studio 队列](../../../packages/studio/src/dispatch/dispatchQueue.ts)接纳进程内 `delivery: 'priority'` 请求时，原子地替换该 Pet 在各 Session 和 scope 下尚未执行的 Studio 工作输入，包括此前排队的优先输入。指令过期、被拒绝或因其他原因未获接纳时，原有输入保持不变。
- 每个被替换的输入按原 Dispatch 身份产生一次 `superseded` 事件。Channel 消息和历史记录保留。Studio 不补做旧输入，也不把它们合并到新请求中。
- [Host 协调器](../../../services/host/src/host/residentPetCoordinator.ts)在异步检查可执行性后确认候选输入仍在队列中。优先请求不中断当前执行，不影响原生 Host 操作和其他 Pet。目标 Session 等待审批时，优先输入仍需等待，其他可执行输入可以运行。

## 显式停止与转做

- Studio Resident Dispatch 的进程内 `kind: "stop"` 接受观察到的 Dispatch、Session 和 scope，可带一份转做请求。普通启动和审批恢复后正在运行的执行共用同一停止入口。恢复后以本次执行的身份为准，不能用先前等待审批的 Dispatch 代替。外部 wire 不接受这组控制字段。
- 明确的停止指令优先于待处理输入。接纳停止时，使该 Pet 已排队但未执行的 Studio 输入失效；不删 Channel 消息，不动其他 Pet 或 Host 会话指令。只有原执行经 Host 确认结算为 `interrupted`，才用普通 Dispatch 接纳转做；结算成审批等待、失败或不可确认时，不接纳替代工作。只停不提交新的工作。
- 对于人类消息，Pet Head 在已绑定的 Channel Session 有正在运行的工作时提供停止工具。公开源消息可帮助模型判断目标；若模型给出源消息 ID，须与观察到的来源一致。Scheduler 或 Trigger 发起的工作即使没有公开源消息也可以停止。
- 停止不要求 @、显式回复或只有一个 Pet 正在工作。同一条消息不重复执行停止。

## 验收

- [确定性 Channel 场景](../../../tests/studio-e2e/src/scenarios/petHeadTimeline.test.ts)中，A 执行时依次接纳普通 B、优先 C 和优先 D。接纳 C 时 B 变为 `superseded`，接纳 D 时 C 也变为 `superseded`。A 正常完成后只执行 D 一次。
- [调度测试](../../../services/host/src/host/residentPetCoordinator.test.ts)覆盖旧项正在检查可执行性时到达的新优先项。[Resident 测试](../../../packages/studio/src/dispatch/residentPetIncomingInput.test.ts)覆盖原生会话、其他来源和待审批的优先项。
- 同一 Channel 一条「停下这个，改做另一件事」：原 Dispatch 收到一次停止，Host 确认结算后才启动新 Dispatch；原消息和附件仍走现有入口。
- 判断过程里原执行已结束、换了执行或 Session：不误杀，不自动重试，不静默新增工作。
- 只是追问、补充或追加：不发停止请求。只停止：不发新任务。
- 其他 Channel、非人类自动消息和待审批暂停点不触发停止并转做。审批恢复后，停止只作用于本次运行的请求。过期的控制指令保留待处理工作。

## Eval

确定性场景用脚本指定模型工具调用，验证从 Channel 到 Host 的实际执行顺序。以下两项候选评测关注停止和转做，未单独评分普通与优先派发的语义区分。

- 在 Mac mini 用真实模型运行候选决策：
  `npm -w @pinpawo-tests/studio-e2e run eval:head-stop -- --live <profile> <new-output.json>`。
  每个样本一次真正的 Function Calling；工具只记录决定，不调用 Dispatch。模型只看合成输入与执行事实，不看用例 ID 或标准答案。按实际工具输出评分，单列误停、漏做和无有效输出，不用另一个模型给分。
- 样本覆盖只停、停后转做、正常追加、先做完再做、续做、仅问进度、否定/引用、未满足的条件、目标未运行、待审批、越 Channel、其他成员和 Pet 自动消息。
- 运行层用确定性集成测试覆盖目标在接纳前切换、Host 未确认结算、另一 Session 正在执行、审批等待和审批恢复后的执行。模型意图正确不代表可以执行；这些保护不能只依赖 prompt。

- 新增分阶段用例：`npm -w @pinpawo-tests/studio-e2e run eval:head-handoff -- --live <profile> <new-output.json>`。在 Mac mini 复用真实 Head Graph 的过滤和相关性路由，再记录候选动作和所指的公开源消息。覆盖最近任务、较早的显式回复、@、多 Pet、Pet Head 自动回复、只追加以及运行目标在接纳前变化。消息距离是线索，显式指向优先；如果同一工作还在推进，不把「继续」一律当作新派发。
- 分开报相关性、已进入第二阶段的动作与目标、以及协调器合约判定。被拦下的样本不进入第二阶段分母。模型专项里的协调器评分仍是无副作用的合约判定。真实协调器集成测试验证停止优先、仅清理该 Pet 已排队的 Studio 指令和结算前无替代入队。
- 后续性能单列一项：每条新消息触发了多少个 Pet、多少次模型调用，以及无关 Pet 的误唤醒率。当前不改变广播和上下文窗口，也不为节省 token 改低相关性评分标准。
