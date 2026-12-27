---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-fork-checkpoint-retry

[English](2026-12-26-fork-checkpoint-retry.md) | 中文

## 概述

带标记的 `compaction/summary` 可以包含 `rejectedOutput`（要求模型给出可见答案并重试成功前丢弃的完整回复）以及 `contextOnlySeqs`（仅用于追加前缀压力摘要上下文的有序保留节点序号）。`rawOutput` 和 `usage` 描述被采纳的调用。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-fork-checkpoint-retry
baseline: false
changes:
  - root: "event:compaction/summary"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "f22103a184ac59389a8e5c7fcc0485f053dda3332b0b22605266d9281eb42e09"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两个可选字段均仅属于 `llmStreamCall: true` 分支。字段缺失时仍按单次仅区域调用回放。相邻的替换消息、遮蔽范围、省略信息和计价规则均保持不变，因此 V4 读取器恢复 Session 时可以忽略这两个字段。旧版回放适配器只能派生被采纳的区域调用，可能导致后续调用或扩展上下文请求错位。要回放两次调用或扩展的仅追加请求，读取器必须识别这两个字段。被丢弃的推理和工具参数保留在日志中，不进入检查点；`contextOnlySeqs` 中的节点继续保留在表面历史中不被遮蔽。

<a id="verification"></a>
## 验证

从源码提取的类型中，只有 `event:compaction/summary` 发生变化。内存中的 V4 检查用新旧读取器恢复了单次调用、重试和扩展记录，并验证了 `omittedSeqs`、`toolResultLimits`、`contextOnlySeqs` 和图片 `coordinateSpace` 的往返一致性。脚本模拟的纯工具调用回复和纯推理回复均先于被采纳的内容块回放，只有被采纳的调用带用量；扩展的仅追加摘要通过 `compaction/summary-context` 还原了精确的上下文后缀，而回退到区域摘要的调用不写入 `contextOnlySeqs`。后续助手流仍排在两次调用之后。

<a id="dev-note"></a>
## 开发备注

无。
