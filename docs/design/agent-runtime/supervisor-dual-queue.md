# Supervisor 双队列与单项委派的历史设计

**历史记录。** [#1131](https://github.com/pinpawo/pinpawo-agent/pull/1131) 和 [#1164](https://github.com/pinpawo/pinpawo-agent/pull/1164) 引入了有序计划、独立工单与 Entry 的单项路由。旧版为两种工作分别选择目标，独立工单优先，计划默认取首个待办。模型需要另外登记当前项的验收结果。

[合并 WorkQueue 前的完整设计和验证记录](https://github.com/pinpawo/pinpawo-agent/blob/1096a00b38826ee7b57371ea92422d5bdbf021c9/docs/design/agent-runtime/supervisor-dual-queue.md)保留当时的适用范围。

当前实现沿用 Entry 的路由名称。Supervisor 只有[一份当前清单](work-queue.md)，模型按 ID 明确选择委派项并独立维护进度。审批恢复和跨轮交接见[运行图设计](run-scoped-supervisor-session.md)。
