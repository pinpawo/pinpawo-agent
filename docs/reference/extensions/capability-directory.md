# Capability 目录协议

> 状态：Capability / Toolkit V2
> 更新：2026-12-31

## 1. 目录结构

```text
<capability-dir>/
└── CAPABILITY.md
```

`CAPABILITY.md` 同时拥有路由 metadata、required Toolkit 依赖和 Markdown instructions：

```md
---
name: inspect
description: "检查代码库并整理证据。"
uses:
  - files
  - shell
  - git
version: 1
icon: magnifyingglass
color: blue
defaultEnabled: true
---

# Inspect

只读取并总结与当前任务相关的内容。
```

## 2. Frontmatter

- `name`：必填；稳定的 Capability route id。
- `description`：必填；Supervisor 用于候选检索和选择。
- `uses`：必填；完整 required Toolkit 列表，可以为空。
- `version`：必填；当前只能为 `1`。
- `icon`、`color`、`defaultEnabled`：可选展示字段。

`description` 应使用 YAML 双引号字符串；内容包含 `:`、`#`、引号或前后空白时，
需要按 YAML 字符串规则正确引用和转义。解析器继续接受早期 v1 loader 读取过的
未引用 description，但新文档不应依赖该兼容语法。

`uses` 的 block list 使用空格缩进，不使用 Tab；Tab 兼容仅用于读取已有 v1 文档。

解析器拒绝未知字段（包括 `entry`）、重复的 Toolkit 名称、空正文和超大正文。

目录 loader 只校验通用 Capability 协议，不知道具体 Host 的保留名。Host Capability
Catalog 在把来源合并为同一个 Agent snapshot 时拒绝重名的定义；不会依赖下游静默
覆盖来决定优先级。`pinpawo capability install` 面向 Chat Host，因此会在复制前额外
拒绝 Chat Host 已拥有的名称；这项限制不进入通用目录 validator。

## 3. 加载与执行

Host 只读取 `CAPABILITY.md`。目录中可以放置 README 和测试脚本，校验、安装和加载
Capability 时均不会导入目录中的 JavaScript 模块。需要编码实现的动作由 Toolkit 提供，
并通过 `uses` 声明依赖。

声明 `entry` 的目录无法通过校验或安装。Chat Host 扫描时会告警并跳过该目录。
Studio 严格加载指定的 Capability 集合时会报告配置错误。

## 4. Studio 的 per-Pet 目录约定

Studio Host 不读取全局 `capability_dirs` 来决定 Pet 能力，也不在 Pet JSON 中维护
Capability 名称列表。它根据已校验的 `petId` 直接推导：

```text
<workdir>/.pinpawo/pets/<petId>/capabilities/
└── <capability>/
    └── CAPABILITY.md
```

`capabilities/` 的每个直接子目录都按本文契约严格加载；损坏定义或同一 Pet 内的
重名会阻止 Host 启动。目录 symlink 可以复用共享定义。不同 Pet 的 registry 相互
独立，因此允许拥有同名但不同内容的 Capability。

## 5. 迁移

旧 `manifest.json/index.js` Capability 格式已删除，不提供兼容层。Loader 会跳过旧目录并输出迁移警告。
