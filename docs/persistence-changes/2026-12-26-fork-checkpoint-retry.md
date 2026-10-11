---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-fork-checkpoint-retry

English | [中文](2026-12-26-fork-checkpoint-retry.zh.md)

## Summary

A marked `compaction/summary` can include `rejectedOutput`, the complete reply discarded before a successful visible-answer retry. `rawOutput` and `usage` describe the accepted call.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-fork-checkpoint-retry
baseline: false
changes:
  - root: "event:compaction/summary"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "b6fd83752eddc724fdb73cba5fe05bdd10b254a5658bb3429803154073eceeb0"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The optional field belongs only to `llmStreamCall: true`. Its absence preserves single-call replay. V4 readers can ignore it when restoring the Session because the adjacent replacement, shadowed range, omission metadata and prices are unchanged. An older replay adapter derives only the accepted call and can misalign subsequent calls. Replaying both calls requires a reader that understands the field. Rejected reasoning and tool arguments remain in the log and stay out of the checkpoint.

<a id="verification"></a>
## Verification

Source extraction changed only `event:compaction/summary`. In-memory V4 checks restored single-call and retried records with both readers and round-tripped `omittedSeqs`, `toolResultLimits` and image `coordinateSpace`. Scripted tool-only and reasoning-only replies replayed before the accepted blocks, with usage on the accepted call alone. The following assistant stream kept its position after both calls.

<a id="dev-note"></a>
## Dev Note

None.
