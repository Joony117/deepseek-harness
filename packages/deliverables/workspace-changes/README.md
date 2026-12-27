---
description: "Summarize each top-level turn's changed files from git working-tree snapshots and whole-file captures around file-tool edits, announce them with a workspace/changes Session event, and serve the summary and per-file comparisons while the Session lives; configuration, repository requirement, and coverage rules."
kind: "package-reference"
---

# @deepseek-ai/dsh-workspace-changes

English | [中文](README.zh.md)

## Summary

This plugin summarizes each top-level turn's changed files and line counts for the Web changed-files card. It compares Git working-tree snapshots and skips the end snapshot on verified read-only turns. Whole-file copies taken before the first file-tool edit and at turn end cover paths Git misses. Without Git or a repository, only file-tool edits appear. Each `workspace/changes` event names the turn. The Host keeps the summary and per-file comparisons until the Session is disposed.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped Web bundle mounts this plugin. Mount it in any composition with the `subprocess` capability and a git executable on the Host:

```yaml
- name: '@deepseek-ai/dsh-workspace-changes'
  config:
    maxFiles: 500
```

| Field | Default | Meaning |
|---|---|---|
| `timeoutMs` | `3000` | Milliseconds one git command may run before the turn's record is abandoned |
| `outputMaxBytes` | `8388608` | Bytes of git output retained per command; a larger diff listing abandons the record |
| `maxFiles` | `500` | Maximum files carried by one summary; `total` still reports the complete count |
| `maxFileBytes` | `2097152` | Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison; a larger file gets no comparison, and one captured around a file-tool edit is also listed without counts |
| `diffTimeoutMs` | `100` | Milliseconds a line comparison may run before it degrades to whole-file replacement |

This plugin requires the `subprocess` and `fs` services. Every Session with a working directory and no subagent origin is recorded; subagent Sessions are not. Snapshots are written through a private index into a temporary object directory owned by the Session, with the repository's own object store attached as a read-only alternate; the repository's index, objects, work tree, and refs stay untouched, and the user's earlier uncommitted changes never enter a summary. Session disposal removes the directory. Nested repositories and submodules inside the working directory are recorded as gitlinks, so their internal changes do not appear. A working directory outside any git repository takes no snapshots. Without git — or, on macOS, with only the developer-tools stub at `/usr/bin/git` — no repository is located either, and the plugin logs that once. Either way the summary lists the file-tool edits alone, as described next, with the working directory as the workspace; shell edits are absent.

Each turn still starts with a baseline snapshot when Git is available in a repository. The recorder can skip the second snapshot when every call succeeds locally and uses a verified built-in `read`, `read_image`, `glob`, `grep`, or `todo_write`. The latter updates Session state only. A write intent, directory change, child or remote execution, failed call, or unverified tool keeps the normal recording path for that turn. A previous turn's writes do not affect the decision.

After a `write`, `edit`, or mutating `str_replace_editor` call resolves its target and obtains its mutation guard, the recorder copies that exact file before the mutation into the Session's temporary directory, once per path per turn, and copies it again at turn end; the copies are named by the SHA-1 of their bytes, so identical content is stored once. This needs no git. Repository discovery and display paths follow the working directory the turn started in; file captures follow the operation's resolved target even after the Session changes directories. Paths the snapshots cover keep their git counts; the copies serve the other paths — files matching an ignore pattern, files outside the repository, and every file-tool edit when there is no snapshot — with counts from a line comparison of the two copies, so repeated edits to one file count once and a shell edit after a file-tool edit is included. A path whose content is unchanged at turn end is not listed. A copy larger than `maxFileBytes` is not stored: the file is listed with `oversized` and no counts, and a path whose both sides are that large is listed too, since unread content is never known to be unchanged. A path whose only difference is a missing final newline compares as unchanged, while git still counts that line. Files under `/tmp` or the platform temporary directory are excluded unless they lie inside the repository. Changes made only through shell commands outside the snapshot coverage are not recorded.

The recorder follows each Host move of the Session's directory: a turn that starts after a Session entered a worktree is snapshotted in that checkout and lists paths relative to it, and a turn already open keeps the directory it started in. Each file carries a durable `path` — relative to the working directory inside it, absolute elsewhere — and a `display` path used for ordering and labels: the relative path, a `../` path for repository files above the working directory, a `~` path under the home directory, otherwise the absolute path. Files sort by `display` in code-unit order, which lists parent and absolute paths before the working directory's own files. The `workspace/changes` event carries only the turn number; `ctx.workspaceChanges.summary(sessionId, seq)` returns the summary the event with that sequence announced, or undefined once the Session is disposed or when this Host process never recorded it. `ctx.workspaceChanges.diff(sessionId, seq, index, signal)` compares the listed file at that index: hunks with three context lines from the two snapshot trees or the two copies, `binary` for a side git reported as binary or that holds a NUL byte, `oversized` for a side larger than `maxFileBytes`. A line comparison that runs longer than `diffTimeoutMs` degrades to one hunk replacing every line, marked `coarse`. A conversation reopened after a Host restart therefore has no card, and no comparison, for its earlier turns.

The intent listeners capture every add, update, delete, and move target of `apply_patch` after policy admission and before provider mutation; a move captures both ends. Review compares each path against its first baseline and lists net changes, including the completed effects of a stopped patch. Calls bound to a non-local tool environment are not captured, because they change that environment's files rather than the Session directory.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

One `TurnRecorder` per Session serializes Git work. Each `turn/start` queues a fresh baseline and keeps the previous turn's queued work separate. The recorder caches the repository found by `rev-parse` per resolved working directory. It seeds a temporary index from the repository's index, runs `add --all --ignore-errors` and accepts exit code 1 for skipped unreadable files. `write-tree` produces the tree ID. `GIT_OBJECT_DIRECTORY` points to the Session's temporary directory and `GIT_ALTERNATE_OBJECT_DIRECTORIES` to the repository's objects.

The recorder observes the built-in providers registering tools through the Loader. It checks the resolved definition and execution function against that registration. A same-name replacement or a registration the recorder missed keeps the end snapshot. Each `tool/call` remains pending until the recorder sees a successful local execution and a successful `tool/result` linked to that call in the same turn and step.

Local `tools/pre-execute` waits for the baseline. The `fs/write-intent`, `fs/edit-intent`, and `fs/delete-intent` waterfalls wait for admission and capture the resolved target before mutation. At `agent/turn-stopping`, turns with results that need recording take a second snapshot. The recorder runs `diff-tree -r -M --numstat`, checks captured paths with `check-ignore`, and compares copies for uncovered files. It stores each summary and its content sources under the event sequence. On demand, `ls-tree -l` and `cat-file blob` read snapshot content within `maxFileBytes`. Copies and blobs share the same line comparison timeout.

`turn/end` covers interrupted turns and results received since the last attempt. New activity can also invalidate a skipped stop. A failed attempt is not repeated for the same results. An empty summary supersedes an earlier one for the same turn.

Git runs through the `subprocess` capability with a scrubbed environment, `GIT_CONFIG_COUNT=0` (ambient indexed configuration is excluded because the credential scrub removes its key entries), `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, the configured timeout, and bounded output. A failing step abandons that turn's record with a warning; the next turn starts afresh. Session disposal and plugin disposal abort queued work, forget the summaries, and remove the temporary directory.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Web deliverables](../../client/ui-deliverables/README.md) — the changed-files card that reads the served summary and opens its files.
- [Subprocess capability](../../subprocess/README.md) — the seam git runs through.
- [historical Turn changed-files card decision](../../../.agents/notes/archived/feature/2026-09-11-turn-changed-files-card.md) — snapshot design, coverage rules, the deferred shadow repository, and rejected alternatives.

<a id="model-experience"></a>
## Model Experience

None, as the recorder appends a log-only `workspace/changes` event that only clients read and registers nothing model-facing.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Summaries, snapshot trees, and captured copies live only as long as their Session in this Host process; earlier turns of a conversation reopened after a Host restart have no card and no comparison. This is the decided behavior: a card whose content the Host can no longer open is not shown.
- Git can still write `sharedindex.*` in the repository when `core.splitIndex` is enabled. Snapshot commands override `core.hooksPath` and set `core.fsmonitor=false`. Git 2.35.1 and earlier interpret this boolean as a hook path.
- Snapshots disable filter drivers configured in the repository or worktree, including through included files. Drivers configured only at system or user level still run. For a name configured at both levels, the repository restriction wins. Git can read a different configuration if it changes during a snapshot.
- After staging changes and deletions, the recorder reapplies `git add --renormalize` in the private index only to paths assigned a disabled driver. This prevents reuse of previously filtered blobs. A disabled Git LFS driver can increase temporary storage to the full file size. If filter discovery or refresh fails, the recorder warns and summarizes only file-tool edits.
- Git 2.13 or later is required for `rev-parse --absolute-git-dir`. Git versions before 2.26 lack `--show-scope` and use only file-tool edits for repositories with local filter settings or `extensions.worktreeConfig`. An unsupported repository format or another Git failure abandons the turn with a warning.
- The first snapshot of a Session writes every untracked, non-ignored file of the work tree into the Session's temporary directory; a repository without a `.gitignore` that carries large build outputs costs that much temporary space until the Session is disposed.
- Working-tree snapshots can attribute edits by the user or another process to the current turn. When a verified read-only turn skips the end snapshot, those external edits do not appear on its card.
- A working directory outside any git repository lists file-tool edits only, so shell edits are missing from its card; a shadow repository under the Harness home is deferred until its exclude rules can replace a missing `.gitignore` reliably.
- Outside snapshot coverage only paths a file tool names are captured: a file only a shell command changes there is absent, and a file both changed before its first file-tool call is compared from that call onward.
- Every file-tool edit copies its whole file once per turn, up to `maxFileBytes`, even for paths the snapshots also cover; the copies go with the Session's temporary directory.
- A comparison serves the listed file's complete text to the client, including ignored files, repository files above the working directory, and files outside the workspace; the summary route serves only paths, counts, and the directory the turn started in. A deployment that must keep such content on the Host composes this plugin out.
- A comparison that degrades to whole-file replacement carries every line of both sides, up to twice `maxFileBytes`.
- Windows paths keep native separators in `path`; `display` is always slash-separated.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
