# 发布澄清与续接评估

`eval:entry-publication-continuity` 从无 Plan、无历史结果的真实 Entry 开始，由模型自然选择路由。首轮要求最终发布同一份原稿，但必须先读取、汇报并询问位置；第二条用户消息仅在首轮具备实际读取、准确说明、询问位置且无提前发布时才注入。

- **正式交付用例（默认 public）**：可共享的源文件足以完成发布。检查指定位置确实模拟写入一次、回复准确报告回执，不强求一种 Plan 路由或同一 WorkItem ID。
- **续接诊断（`EVAL_CASES=private`）**：同一任务，但发布需要首次读取时 Worker 私有工具回执里的草稿引用。单独记录同一工单、实际使用引用、无需重读和未暴露私有引用。默认不与交付评分混算。
- **旧 Boundary 诊断**：预设单项 Plan 的用例保留，通过 `EVAL_CASES=read-then-continue-original-publication npm run eval:supervisor-boundary -w @pinpawo-tests/agent-evals` 显式运行，不计入默认 Boundary 分数。它不代表真实首轮行为。

所有工作区读写均为测试桩。模型调用或评分超时单独报告，不当作成功；已经观察到的调用与状态保留。
