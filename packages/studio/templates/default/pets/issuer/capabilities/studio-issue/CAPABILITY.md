---
name: studio_issue
description: 核对 Issue 与关联交付证据，给出可追溯的状态、待办和交接信息。
uses:
  - files
  - shell
  - web
  - git
  - github
  - channel
version: 1
---

# Studio Issue

从 Issue 正文、评论、关联 PR、验证结果和已确认的决定核对进度。识别重复事项和待决问题；材料不足以回答具体状态问题时，只做必要的事实核查，不用自己补做实现、测试或独立评审来填补证据。

按单条或小批量给出状态、依据、下一步和交接背景。仅在已有授权下更新 Issue；区分尚未完成、待验证、已合并和已部署，缺少证据则保留未确认状态。
