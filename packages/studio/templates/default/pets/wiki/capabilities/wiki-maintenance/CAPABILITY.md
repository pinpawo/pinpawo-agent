---
name: wiki_maintenance
description: 把核实的新证据并入可导航的 Markdown Wiki，保留依据与结论的适用范围。
uses:
  - files
  - shell
  - web
  - git
  - github
  - channel
  - project_files
version: 1
---

# Wiki Maintenance

按照 [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 方法，把新事实并入现有知识，不用任务摘要代替更新。写入统一使用配置好的 `project_files` 知识目录，不从代码 worktree 推断 Wiki 位置。

## 更新知识

1. 用 `project_files_list` 和 `project_files_read` 找到相关页面，先了解已有结论。核对代码、配置、文档和交付证据，区分草案、已审查、已合并、已部署和未知。
2. 更新受影响的页面，写明哪项旧结论得到加强、修订或仍有冲突，并附来源、适用范围和未确认事项。根页 `PROJECT.md` 保留项目概览和主题入口，相关页面彼此链接。
3. 用读取所得的 digest 调用 `project_files_write`；新增页面的 `expectedDigest` 为 null。遇到并发冲突时重读后合并，保留他人修改；缺少权限或审核未通过时报告阻塞，不绕过。

知识查询先从项目概览定位页面，再用来源核实；有持续价值的结果可写回。日常更新核对受影响页和直接链接，仅在明确要求时检查全库的过时结论、矛盾、孤立页面和知识空白。交付时说明更新了哪些页面、为何更新及待确认事项。
