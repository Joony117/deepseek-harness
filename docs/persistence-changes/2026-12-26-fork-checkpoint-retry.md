---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-fork-checkpoint-retry

English | [中文](2026-12-26-fork-checkpoint-retry.zh.md)

## Summary

A marked `compaction/summary` can include `rejectedOutput`, the complete reply discarded before a successful visible-answer retry, and `contextOnlySeqs`, the ordered retained surface node seqs included only for context during an append-only pressure summary. `rawOutput` and `usage` describe the accepted call.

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
    after: "f22103a184ac59389a8e5c7fcc0485f053dda3332b0b22605266d9281eb42e09"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both optional fields belong only to `llmStreamCall: true`. Their absence preserves single-call, region-only replay. V4 readers can ignore them when restoring the Session because the adjacent replacement, shadowed range, omission metadata and prices are unchanged. An older replay adapter derives only the accepted region call and can misalign subsequent calls or expanded scope requests. Replaying both calls or expanded append-only requests requires a reader that understands both fields. Rejected reasoning and tool arguments remain in the log and stay out of the checkpoint, and `contextOnlySeqs` nodes remain unshadowed on the surface.

<a id="verification"></a>
## Verification

Source extraction changed only `event:compaction/summary`. In-memory V4 checks restored single-call, retried and expanded records with both readers and round-tripped `omittedSeqs`, `toolResultLimits`, `contextOnlySeqs` and image `coordinateSpace`. Scripted tool-only and reasoning-only replies replayed before the accepted blocks, with usage on the accepted call alone, and expanded append-only summaries reconstructed the exact context-only suffix via `compaction/summary-context` while fallback region calls omitted `contextOnlySeqs`. The following assistant stream kept its position after both calls.

<a id="dev-note"></a>
## Dev Note

None.
