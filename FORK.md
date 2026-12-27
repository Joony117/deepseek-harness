# This checkout is a FORK — read before any git command

This is not a normal clone of deepseek-harness. It carries local work that does
not exist upstream, and `origin` is the **real upstream repository**. History of
earlier moves (rc.1 cutover, rc.3 rebase, 0.2.2-rc.5 rebase, review rounds) lives
in the tracker (`E:\local-qwen-tracker`) and in W's `change_log.md`, not here.

| Fact | Value |
|---|---|
| Working branch | `codex/harness` — all local work lives here |
| Fork base | tag `dsh-v0.4.0-rc.1` (`a27af8b2726eccfcbdbffc1c79b5100248bb81bc`) |
| Previous base | tag `dsh-v0.2.2-rc.5` (`9c2670d3bce5275e0d1610272958121af87787bb`), branch `codex/harness-0.2.2-rc.5` (`43bbf17434`) |
| Rollback | branch `codex/harness-0.2.2-rc.5` + pre-swap `~/.dsh` robocopy backup (downgrade without backup is unsafe: RC.1 writes new V4 same-version fields and upgrades workspace/schedule storage to V3) |
| Runtime floor | Node `^24.22.3 \|\| >=26.13.1` (`v24.22.3` staged locally), `pnpm@11.28.5` |
| Upstream default branch | `master` (**not** `main`) |
| `origin` | `https://github.com/deepseek-ai/deepseek-harness.git` — upstream; push URL locally set to `DISABLED-push-to-upstream-forbidden` |
| `fork` | `https://github.com/Joony117/deepseek-harness.git` — the owner's personal fork; the only push target |
| Consumed by | `E:\Qwen3.8_27b\run-dsh-fork.ps1`, which runs `apps/cli/lib/bin.js` |
| Read by | `E:\Qwen3.8_27b\plugins\learning-supervisor.mjs` parses the Working branch row above; keep it the only row of that name |
| Tracker | `E:\local-qwen-tracker` (shared with W; never create another) |

## Rules

1. **Agents may commit, move branches and push to `fork`.** The owner (2026-11-20, verbatim):
   "delete that fork rule, as long as you commit/push to my fork in my GH you can do what ever,
   just dont push to the main DSH devs github". Steps 5 and 6 of the move below still need an
   owner go: they change the live `~/.dsh`, not git.
2. **Push to `fork` only.** `origin` is upstream and its push URL is disabled locally;
   never undo that. Never open an upstream PR unless the owner asks for it.
3. **Live F stays clean on the working branch.** `git status` in `E:\deepseek-harness`
   is empty, and `master` stays a clean mirror of `origin/master`.
4. **Never `reset --hard`, `clean -fd` or `checkout .`.** The gitignored build output
   (`apps/cli/lib/`, `packages/*/lib/`) is what the launcher runs.
5. **Local ignores go in `.git/info/exclude`** (`.agent-results/`, `.serena/`), never in
   `.gitignore`, so the tracked ignore file stays byte-identical to upstream.
6. **Upstream comes in only by tag, in a staging clone.** Never merge `master`, never
   rebase in live F.
7. **No fork banner in `AGENTS.md`.** Upstream sizes it to its ceiling; W's `CLAUDE.md`
   already points readers here.

## What the fork carries (over `dsh-v0.4.0-rc.1`)

Reconstructed cleanly on `dsh-v0.4.0-rc.1` (`a27af8b272`) from the 87-commit `0.2.2-rc.5` fork stack
with full `Fork-Source:` trailers and adversarial review hardenings:

| Area | What |
|---|---|
| Workspace manifest links | Links optional `@deepseek-ai/dsh-client-commands` in `ui-workspace`, `@deepseek-ai/dsh-jobs` in `goal-round-driver`, and `@deepseek-ai/dsh-compaction` / `@deepseek-ai/dsh-token-meter` dev dependencies in `tool-skill` (reflected in `pnpm-lock.yaml`). |
| (l) Absolute `taskkill.exe` | `packages/subprocess/subprocess-local`: resolves `%SystemRoot%\System32\taskkill.exe` (with drive-rooted validation and `C:\Windows` fallback) in both `spawn.ts` and `windows-inspector.ts` so a workspace `taskkill.exe` never shadows the system binary (`lq-c8rv`). |
| Windows ACL grant hint | `packages/sandbox/sandbox-local`: classifies Win32 error 5 during workspace ACL preparation and appends a safe, quoted `icacls` hint without `/T` or `/Q`, preserving original errors and cleanup failures. |
| (c), (h), (i) Plugin compat shims | `packages/llm/llm`: retains `CallId` type/constructor alias (listed in `scripts/plugin-entry-existing-exports.ts`). `packages/core/tools`: translates retired 0.1.x `{ kind: 'plugin', plugin }` `deferContext` sources to `{ kind: 'plugin:<name>' }`. `packages/client/ui-primitives`: exports `IconSparkle16 = IconSparkleRegular` from `src/client/icons/index.tsx`. |
| (d), (d2), (o), (p) Boot & CLI `--explain` | `packages/boot/app-boot` & `apps/cli`: `DSH_STRICT_STARTUP=1` turns any failed/pending/rejected startup entry or compatibility-preflight denial into a fatal startup error before mutation (`allow-version` still admits). `renderConfigDump` + `renderConfigTrace` power `dsh --dump-config --explain` as valid commented YAML (`qp-0jb`). Updates `dsh-doc` `composition-reference.md` (`qp-fnm`). |
| (v) `skill-filesystem` `excludeSkills` | `packages/skill/skill-filesystem`: optional `Config.excludeSkills` (`string[]`, default `[]`) excludes exact case-sensitive frontmatter names across local, trusted bundled, and execution-host roots from both discovery and `get()`. |
| (n) Partial FS search refusal guards | `packages/fs/tool-fs-search`: layers on RC.1's `classifySearchRun` (`5f3dc8397e`) to reject exit-2 results when stderr names the explicit target itself or mixes per-path I/O errors with other diagnostics, while preserving valid hits on truncated OS-error stderr (`lq-1gux`). |
| LLM `promptCache` & `preserveThinking` | `packages/llm/llm` & `packages/llm/llm-pi-ai`: exposes `PromptCacheReuse = 'append-only'` on `LlmResolvedModelInfo` and opt-in `preserveThinking` (`preserve_thinking: true` on `openai-completions`), plus strict Chat Completions adjacent-user coalescing and safe output-cap overflow handling. |
| (b), (k), (q), (r) Compaction engine & replay | `packages/compaction/compaction`, `compaction-basic`, `compaction-tool-result-pruner`, `llm-replay`: adds `## Evidence Appendix` (max 10 directly observed lines), `normalizeSummaryText()` (stripping nested/unclosed scratchpad tags), one bounded visible-answer retry for tool-only / reasoning-only stops (recording `rejectedOutput`), durable `contextOnlySeqs` + `compaction/summary-context` for reconstructable append-only pressure expansion, target-route image pricing, headroom-clamped summary output caps, automatic failure bracketing, unread tool-result protection, and `docs/persistence-changes/2026-12-26-fork-checkpoint-retry.{md,zh.md,schema.json}`. |
| Agent loop stop & empty-stop recovery | `packages/core/agent-loop`: separates per-step ending from sticky `max-tokens` turn outcome (`lq-wuvb`), and classifies reasoning-only empty stops cleanly in RC.1's `agent/request-finish` lifecycle so recovery plugins can retry. |
| Context ordering & `nestedOnTouch` | `packages/context/agent-instructions`, `packages/skill/tool-skill`, `packages/core/agent-loop`: unconditionally places stable workspace instructions, skill catalog, and runtime snapshot before the first user prompt on fresh sessions; adds `nestedOnTouch` controls for repeated nested instruction injection and opt-in `dedupeVisibleSkills`. |
| (j), (w) Subagent message budgets | `packages/subagent/*`: enforces `maxSteps`, `deadlineMs`, and `stallMs` per direct-parent or host message across the child subtree (preventing sibling/grandparent/descendant renewals, accounting pre-step rewrites accurately, and closing pending/queued descendant restart races; `lq-438r` `#6`, `#18`). |
| Goal round driver job quiescence | `packages/goal/goal-round-driver`: waits for session-owned `running`/`stopping` jobs before advancing rounds and isolates goal unload cancellation so unrelated human turns are never aborted. |
| (a), (w) Conservative Session Delete (backend) | `packages/session/session-persistence`, `session-persistence-jsonl`, `packages/workspace/workspace`, `packages/api/session-controller`, `packages/liveshare/liveshare`: exposes `capabilities.verifiedDelete` and non-truncating POSIX lease open (`lq-438r` `#4`, `#9`), owner-only `@Remote('delete')` (`session/delete`) and optional `ISessions.delete?` layered onto RC.1's `deletion.ts` and `WorkspaceRegistry`, refusing active/queued/maintenance/subagent-owned/descendant sessions without cascading (`lq-438r` `#7`). |
| (a2), (a4), (t), (u) Workspace Delete UI, `/clear`, Multiselect | `packages/client/ui-workspace` & `ui-primitives`: confirmed single & bulk session delete (menu order 475) with per-Session version invalidation and workspace-owned bulk-delete lock/diagnostics, draft-safe `/clear`, keyboard + pointer range multiselect with flat subscriptions, and all 8 locales. |
| (m) Client pacing, hidden views, trajectory & security | `packages/client/ui-conversation`, `ui-chat`, `ui-trajectory`, `session-inspector`, `packages/host/frontend-static`, `apps/desktop`: 66 ms trailing streaming timer, steady busy turn mark, hidden-view deactivation integrated with RC.1 retention, lazy trajectory search, `X-Content-Type-Options: nosniff` + `Referrer-Policy: no-referrer` static headers, and restricted desktop permission grants with exact origin/port checks (`lq-2j5v`). |
| (e) This file & regenerated catalogs | Updated `FORK.md` plus regenerated RC.1 catalogs, persistence schema/changes, CLI help, doc graphs, and verified bilingual pairing records. |

### Dropped / Superseded at `dsh-v0.4.0-rc.1`

- **(s) Vitest `--configLoader native`:** Dropped. RC.1's `vitest.config.ts` imports `sourceRemotePlugin` -> `typert/generator`, which uses TypeScript constructor parameter properties rejected under Node strip-only loading (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`). Upstream's default Vitest config loader is retained.
- **Session-title reasoning override (`5a36a10b18`):** Dropped. Upstream `e6703cbee1` selects the lowest supported effort natively via `auxiliary-model`.
- **`workspace-changes` read-only snapshot skip (`e0e1610992` partial):** Reverted to pristine RC.1 after review proved tool wrappers and cross-turn background jobs can mutate files under a trusted read tool definition; `workspace-changes` is disabled in our W web overlay.
- **0.2.2-rc.5 `FORK-baseline.txt` and `possible_bugs.md`:** Retired; record fresh RC.1 baseline evidence outside the tree during Step 3.

Generated catalogs, doc graphs, and `*.i18n.yaml` records are not carried as hand edits: they are regenerated in Step 3.

## Delete invariants (all ours; upstream has no client `session/delete`)

Upstream PRs #10134 and #10140 added host-only cascading workspace deletion (`workspace/delete`), not client-facing single-session `session/delete`. Our conservative single-session `session/delete` enforces:

1. **Verified delete capability:** Deletion refuses unless `persistence.capabilities()` reports both `delete: true` and `verifiedDelete: true`.
2. **Exclusive single-writer reservation:** Admission acquires the backend's verified destructive reservation without queuing; a held claim or active read/migration handle refuses (`live` / `loading`).
3. **Dual waiting & admission fences:** The controller raises the deletion fence, awaits every pending resume AND create for the id (`Promise.allSettled`), and refuses if either inbox queue holds pending input or exclusive maintenance (e.g., manual compaction) is active.
4. **No interruption of running work:** A `running` Agent is refused, never aborted. An idle, empty-inbox owned Agent is disposed only after verification passes.
5. **Header & detached-subagent proof:** Every canonical generation's header is proven for the requested id, and all generations are inspected so an empty newer generation cannot hide an older subagent-owned header (`subagent-owned`).
6. **Size & link refusals:** An unidentifiable header on a non-empty file refuses (`unidentifiableHeader`); directory links (`linkShapedDirectory`) and non-regular generation files (`irregularGeneration`) refuse; leftover sidecars on retry surface errors rather than silently succeeding (`lq-438r` `#9`).
7. **Non-truncating POSIX lease open:** Lease acquisition uses `O_CREAT | O_WRONLY | O_NOFOLLOW` + `lstat` (`lq-438r` `#4`).
8. **Authoritative removal & abort honesty:** Only a claimed delete publishes `api-session/removed` after durable absence; late abort after rename never masks an incomplete deletion failure.
9. **Stale confirmation protection:** Both single and bulk UI confirmations capture per-Session versions and revalidate identity/access before dispatch so an ID reuse never deletes a replacement session.
10. **Durable bulk-delete lock:** Bulk deletion state and diagnostics live on the workspace store, surviving sidebar collapse/unmount, and nothing is removed locally until the host publishes `api-session/removed`.

Known operational boundaries (inherited from `lq-438r`):
- **LiveShare (`#1`):** Stop shares covering a session before deleting it if LiveShare is enabled; grants are keyed by session ID.
- **Multiple harness processes (`#8`):** Run one harness process per JSONL root for create and delete.
- **Concurrent external filesystem replacement (`#10`):** Delete assumes external processes do not swap session directories or files between verification and removal.
- **Non-cascading child subagents:** `session/delete` refuses deleting a session with active/known descendants unless confirmed and never silently cascades onto separate child session directories.

## Rebasing onto a new upstream tag

Live F is not touched until the swap. `S` is a fresh staging directory (e.g. `E:\staging-dsh-0.4.0-rc.1`).

**0. Preconditions.** Live F clean (rule 3), no linked worktrees depending on live F's `.git` directory if relocating directories, no active learning campaign in `~/.dsh/storages/dsh_learning.json`, and no active benchmark or model-server run sharing live F or W.

**1. Staging clone** (no object sharing):

```powershell
git clone --no-local E:/deepseek-harness $S/harness
git -C $S/harness remote set-url --push origin DISABLED-push-to-upstream-forbidden
git -C $S/harness fetch https://github.com/deepseek-ai/deepseek-harness.git --tags
git -C $S/harness branch backup/pre-rebase-<bead> codex/harness
git clone --no-local $S/harness $S/pristine
git -C $S/pristine checkout <new-tag>
```

**2. Port or rebase onto `<new-tag>`** in `$S/harness` (never in live F), taking upstream's side for generated files.

**3. Install, regenerate, typecheck, build, and gate** (pin Node `v24.22.3` and cached `pnpm@11.28.5`, set `$env:pnpm_config_verify_deps_before_run = 'error'`, `$env:DSH_TYPESCRIPT_COMPILER = 'typescript7'`, and `$env:DSH_GATE_CONCURRENCY = '1'` when sharing the host):

```powershell
$Node = 'E:\staging-dsh-0.4.0-rc.1\runtime\node-v24.22.3\node.exe'
$Pnpm = 'C:\Users\Joony\AppData\Local\node\corepack\v1\pnpm\11.28.5\bin\pnpm.mjs'
$env:PATH = "$(Split-Path $Node);$env:PATH"
$env:pnpm_config_verify_deps_before_run = 'error'
$env:DSH_TYPESCRIPT_COMPILER = 'typescript7'
$env:DSH_GATE_CONCURRENCY = '1'
$env:DSH_CLI_HELP_CONCURRENCY = '1'

# Frozen install (CI=true avoids mutating git hooks via lefthook postinstall)
$env:CI = 'true'; & $Node $Pnpm install --frozen-lockfile; $env:CI = $null

# Regenerate all RC.1 catalogs & references
foreach ($script in @(
  'gen-tsconfig-paths','gen-sdk-preset-patches','gen-session-format-catalog',
  'gen-official-bundle-catalog','gen-provider-data','gen-cordis-catalog',
  'gen-cordis-inspect-catalog','gen-client-catalog','gen-config-catalog',
  'gen-plugin-packages','gen-tool-catalog','gen-persistence-catalog',
  'gen-doc-graphs','gen-cli-help','gen-third-party-notices'
)) { & $Node $Pnpm run $script }

# Refresh bilingual pairing records ONLY for fork-modified pairs
& $Node $Pnpm run verify-translation-pairing --list
& $Node $Pnpm run verify-translation-pairing --write <changed-english-paths...>

# Verify typecheck, build, persistence, hygiene, and targeted/full Vitest
& $Node $Pnpm run typecheck
& $Node $Pnpm run build
& $Node $Pnpm run verify-persistence-changes
& $Node $Pnpm run verify-persistence-releases
& $Node $Pnpm run verify-persistence-formats
& $Node $Pnpm run verify-persistence-catalog
```

**Windows `.NET 10 SDK` build note:** RC.1's Windows CUA helper (`packages/computer-use/cua-windows/native`) and animator (`packages/computer-use/cua-animations/native`) require C# 14 / **.NET 10 SDK**. Setting `DSH_SKIP_CUA_HELPER_BUILD=1` skips `cua-windows` (writing an explicit skip marker) but does **not** disable `cua-animations/native/build.mjs` if an older `dotnet` (e.g. .NET 9) is on `PATH`. Never report a CUA-skipped build as a full CUA build; install `.NET 10 SDK` when CUA native artifacts are needed.

**4. W checks against the staged built tree** (against a staged copy of W with all W candidate patches applied):
- `w-imports-check.mjs` -> ends `ALL PRESENT`.
- `config-gate.mjs` (`--dump-config` and `--dump-config --explain` on web & headless overlays) -> exit 0, zero unexpected warnings.
- `bench-preflight.mjs` -> exit 0, zero peer-range denials.
- `staged-plugin-tests.ps1` + W plugin unit tests (`gd2`, `nano-turn-policy`, `compaction-task-pin`, `turn-recovery`, `evidence-control`, `repo-tools`, `ponytail-mode`, `command-doctor`, etc.).
- `keyless-boot.ps1` (`--port 0`, `DSH_STRICT_STARTUP=1`, scratch `DSH_HOME`) -> zero warnings, engine worker & expected W plugins active.

**5. Dry run on a copy of `~/.dsh`** (owner go; never open credentials):
- Stop live harness, confirm exit, robocopy `~/.dsh` with `/E /SJ /SL /COPY:DAT /DCOPY:DAT`.
- Verify session migration counts (`listed == directories`, zero refusals) and rehearse full rollback into an empty scratch home with the previous tree.

**6. Swap** (owner go):
- Confirm Step 0 preconditions (including checking for linked git worktrees on live F before any directory move).
- Stop all web and headless harness processes, back up `~/.dsh` with `robocopy /E /SJ /SL /COPY:DAT /DCOPY:DAT`, snapshot W `.prev` copies, preserve `codex/harness-<old-version>`, switch `codex/harness` cleanly, install & build with Node `v24.22.3`, apply W candidates, restart, and run the live UI delete smoke test.
- **Rollback order:** Always quarantine the new-era `~/.dsh`, restore W, F, and Node runtime FIRST, verify their identities, and restore the pre-swap `~/.dsh` backup LAST so the new runtime can never open the restored old home.
