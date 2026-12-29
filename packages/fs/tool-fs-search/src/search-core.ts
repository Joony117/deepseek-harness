/**
 * Interprets local and remote ripgrep results for glob and grep. Parse only complete in-memory stdout
 * within the raw byte budget. Spill formatted results separately so raw transport data never becomes the
 * recovery artifact.
 * @see [How a search runs](../README.md#how-a-search-runs)
 * @module @deepseek-ai/dsh-tool-fs-search/search-core
 */

import { posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { isLocalPathWithBaseAllowed } from '@deepseek-ai/dsh-http-proxy'
import { spawnRipgrep } from '@deepseek-ai/dsh-util-ripgrep'
export { resolveRgPath } from '@deepseek-ai/dsh-util-ripgrep'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ItemRetainer, TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/**
 * Default cap on the complete raw `rg` stdout the tools will parse (the
 * `rawOutputMaxBytes` config), matching Claude Code's ripgrep raw buffer.
 */
export const RAW_OUTPUT_MAX_BYTES = 20_000_000

/**
 * Default cooperative tool-call timeout budget in milliseconds (the `timeoutMs`
 * config), attached to both tool definitions for
 * `@deepseek-ai/dsh-tool-call-timeout-policy` to enforce through `exec.signal`.
 */
export const SEARCH_TIMEOUT_MS = 30_000

/**
 * Default cap in bytes on the retained stderr tail of one search run — a
 * diagnostic excerpt only (the tool never reads a stderr spill path, and the
 * collect disposition requests none). The excerpt rides in `SEARCH_*` error
 * messages and, for a partial search, in the model-facing result.
 */
export const SEARCH_STDERR_MAX_BYTES = 64 * 1024

/** Default terminate grace period for a search process (ms). */
export const SEARCH_GRACE_MS = 3_000

/**
 * Default cap in bytes on one search's serialized `presentationMeta` (the
 * `searchMetaMaxBytes` config). The inline match/path caps already bound the item
 * COUNT, but retained matches of a broad search (many long lines) can still
 * serialize to hundreds of kilobytes, and `meta` is persisted with the session
 * log and re-sent on every request. A deployment's final output budget
 * (`dsh-spill-policy`) only shrinks a result's `content`, never its `meta`, so the
 * projection owns this cap. 64 KiB holds the full default-capped result of a
 * typical search while bounding the pathological one.
 */
export const SEARCH_META_MAX_BYTES = 65_536

/**
 * Stable, machine-routable codes for search failures. Package-owned (not
 * `FsErrorCode`) because these tools are spawn-backed discovery, not `ctx.fs`
 * provider operations: `SEARCH_INVALID_PATTERN` — ripgrep rejected the regex or
 * glob; `SEARCH_FAILED` — the search could not run or its results were unusable
 * (a failed `rg` launch, a fatal exit or diagnostic, signal kill, malformed
 * `--json`); `SEARCH_RAW_OUTPUT_OVERFLOW` —
 * raw `rg` output exceeded `rawOutputMaxBytes` or stayed truncated after that
 * requested stdout budget; `SEARCH_ABORTED` — the cooperative tool timeout or
 * caller cancellation cut the search short.
 */
export type SearchErrorCode =
  | 'SEARCH_INVALID_PATTERN'
  | 'SEARCH_FAILED'
  | 'SEARCH_RAW_OUTPUT_OVERFLOW'
  | 'SEARCH_ABORTED'

/**
 * Typed search failure. Extends {@link HarnessError} so it carries a stable
 * {@link SearchErrorCode} and chains `cause`; the tool registry exposes
 * `{ name, code }` on `isError` results so retry/permission/UI layers can
 * branch without parsing messages.
 */
export class SearchError extends HarnessError {
  override readonly code: SearchErrorCode

  constructor(message: string, code: SearchErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

/** The completed acquisition of one `rg` run: complete stdout, the resolved workdir, and how ripgrep exited. */
export interface RipgrepRun {
  /** Complete raw stdout retained by the subprocess seam within the requested cap. */
  stdout: string
  /** The resolved working directory the command ran in (the display-relativization base). */
  workdir: string
  /** The platform running ripgrep determines how to interpret its paths. */
  platform: string
  /** ripgrep's exit status: 0 found results, 1 found none, 2 reported an error on some paths. */
  exitCode: number
  /** The stderr diagnostic excerpt, trimmed and marked when the seam dropped bytes; empty when ripgrep wrote none. */
  stderr: string
  /** Retained stderr before trimming or adding the display marker. */
  readonly stderrTail: string
  /** Whether the retained tail can start partway through a diagnostic. */
  readonly stderrTruncated: boolean
}

/** How one finished run must be treated once its stdout is parsed ({@link classifySearchRun}). */
export interface SearchRunOutcome {
  /** Fatal failure: the caller throws it and reports no results. */
  readonly error: SearchError | undefined
  /**
   * Diagnostics of a partial search, for a result that stands but does not
   * cover every path; `undefined` for a complete search.
   */
  readonly incomplete: string | undefined
}

/**
 * The retained stderr tail as a diagnostic excerpt, with a truncation note when
 * the subprocess seam dropped bytes.
 */
function stderrExcerpt(stderrText: string, truncated: boolean): string {
  const text = stderrText.trim()
  if (text.length === 0) return ''
  return truncated ? `${text} [stderr truncated]` : text
}

/**
 * Classify a nonzero-exit `rg` run into the search error vocabulary. There is
 * no shell layer, so an exit 127 or shell "command not found" text cannot
 * occur — a launch failure rejects at spawn (see {@link runRipgrep}).
 */
function classifyRunFailure(toolName: string, { exitCode, stderr, stderrTail }: RipgrepRun): SearchError {
  if (/^rg: (?:regex parse error:$|error parsing glob '.*': )/imu.test(stderrTail)) {
    return new SearchError(`${toolName} pattern rejected by ripgrep: ${stderr}`, 'SEARCH_INVALID_PATTERN')
  }
  return new SearchError(`${toolName} search failed (exit ${exitCode})${stderr.length > 0 ? `: ${stderr}` : ''}`, 'SEARCH_FAILED')
}

/** An error on the requested path itself or a path I/O error mixed with another diagnostic. */
function hasFatalDiagnostic({ stderrTail, stderrTruncated }: RipgrepRun, targetPath: string | undefined): boolean {
  let hasPathError = false
  let hasOtherDiagnostic = false
  for (const [index, raw] of stderrTail.split('\n').entries()) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (targetPath !== undefined && line.startsWith(`rg: ${targetPath}: `)) return true

    // Only the first physical line can be cut. A retained rg prefix still identifies a report.
    if (stderrTruncated && index === 0 && !line.startsWith('rg: ')) continue
    if (/^rg: .+: /u.test(line) && /\(os error \d+\)$/u.test(line)) {
      hasPathError = true
    } else {
      hasOtherDiagnostic = true
    }
  }
  return hasPathError && hasOtherDiagnostic
}

/**
 * Classify one finished run against the results the caller parsed from its
 * stdout.
 *
 * Exit 2 keeps results with the retained diagnostics, even when stderr is empty.
 * It fails if there are no results, ripgrep rejected the pattern, or the retained
 * diagnostics name the explicit target itself or mix path I/O errors with other
 * diagnostics. Exit codes outside 0, 1 and 2 are fatal.
 *
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param run - the finished run.
 * @param found - how many results the caller parsed from `run.stdout`.
 * @param targetPath - the explicit `path` as passed to ripgrep, or `undefined` to skip the target check.
 * @returns the fatal error, the partial-search diagnostics, or neither.
 */
export function classifySearchRun(toolName: string, run: RipgrepRun, found: number, targetPath?: string): SearchRunOutcome {
  if (run.exitCode === 0 || run.exitCode === 1) return { error: undefined, incomplete: undefined }
  const error = classifyRunFailure(toolName, run)
  if (run.exitCode !== 2 || found === 0 || error.code === 'SEARCH_INVALID_PATTERN'
    || hasFatalDiagnostic(run, targetPath)) {
    return { error, incomplete: undefined }
  }
  return { error: undefined, incomplete: run.stderr }
}

/**
 * The model-facing note that marks a partial search result: the caller keeps
 * what ripgrep found and states what the result does not cover.
 */
const PARTIAL_SEARCH_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'

/**
 * Append one run's partial-search diagnostics and the note that marks the
 * result incomplete.
 *
 * The note ends the result so that it survives the deployment's output budget,
 * which keeps a head and a tail of an oversized result and drops the middle; a
 * result's matches can already exceed that budget on their own.
 *
 * @param text - the complete formatted result.
 * @param incomplete - the run's diagnostics, or `undefined` for a complete search.
 * @returns the result text; unchanged when every path was searched.
 */
export function withPartialDiagnostics(text: string, incomplete: string | undefined): string {
  if (incomplete === undefined) return text
  return incomplete.length > 0 ? `${text}\n\n${incomplete}\n\n${PARTIAL_SEARCH_NOTE}` : `${text}\n\n${PARTIAL_SEARCH_NOTE}`
}

/** An abort can race either process creation or settlement. */
function checkSearchAbort(toolName: string, signal: AbortSignal, cause?: unknown): void {
  if (signal.aborted) {
    throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED', { cause })
  }
}

/** Exit facts and retained output of one finished `rg` process, run locally or on an execution host. */
export interface RipgrepOutcome {
  /** Exit code; null when a signal ended the process. */
  readonly exitCode: number | null
  /** Terminating signal; null after a normal exit. */
  readonly signal: string | null
  /** Retained standard output. */
  readonly stdout: string
  /** Whether earlier standard output was discarded. */
  readonly stdoutTruncated: boolean
  /** Retained standard error. */
  readonly stderr: string
  /** Whether earlier standard error was discarded. */
  readonly stderrTruncated: boolean
}

/**
 * Interpret one finished `rg` process, wherever it ran: an aborted call is `SEARCH_ABORTED` and a signal
 * `SEARCH_FAILED`. Discarded stdout, or complete stdout over `rawOutputMaxBytes`, fails as
 * `SEARCH_RAW_OUTPUT_OVERFLOW` before anything parses a partial result. Every exit code passes through with the
 * retained stderr and its truncation flag so {@link classifySearchRun} can distinguish a cut line from a
 * complete diagnostic after parsing stdout.
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param signal - the call's abort signal.
 * @param outcome - the process's exit facts and retained output.
 * @param rawOutputMaxBytes - cap on the complete raw stdout the tool will parse.
 * @param discarded - what the overflow failure says, after the tool name, about stdout whose earlier bytes were discarded.
 * @returns the complete stdout, exit code, raw stderr tail, truncation flag and display excerpt.
 * @throws SearchError for an aborted call, a signal, or unusable raw output.
 */
export function interpretRipgrep(
  toolName: string, signal: AbortSignal, outcome: RipgrepOutcome, rawOutputMaxBytes: number, discarded: string,
): Omit<RipgrepRun, 'workdir' | 'platform'> {
  checkSearchAbort(toolName, signal)
  if (outcome.signal !== null || outcome.exitCode === null) {
    throw new SearchError(`${toolName} search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED')
  }
  const narrow = 'narrow pattern, path, or include and retry'
  if (outcome.stdoutTruncated) throw new SearchError(`${toolName} ${discarded}; ${narrow}`, 'SEARCH_RAW_OUTPUT_OVERFLOW')
  const bytes = Buffer.byteLength(outcome.stdout, 'utf8')
  if (bytes > rawOutputMaxBytes) {
    throw new SearchError(
      `${toolName} produced ${bytes} bytes of raw output, over the ${rawOutputMaxBytes}-byte cap; ${narrow}`,
      'SEARCH_RAW_OUTPUT_OVERFLOW',
    )
  }
  const { stdout, exitCode, stderr: stderrTail, stderrTruncated } = outcome
  return { stdout, exitCode, stderrTail, stderrTruncated, stderr: stderrExcerpt(stderrTail, stderrTruncated) }
}

/**
 * Refuse Windows UNC shares and disallowed NT device paths before spawning ripgrep.
 * @param toolName - tool name for diagnostics (`grep` or `glob`).
 * @param path - optional caller-supplied target path.
 * @param workdir - optional search working directory.
 * @param platform - filesystem platform; defaults to the current host platform.
 * @throws SearchError with `SEARCH_FAILED` when local-only mode rejects the path.
 */
export function assertSearchPathAllowed(
  toolName: string,
  path: string | undefined,
  workdir?: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const candidate = path ?? workdir
  if (candidate !== undefined && !isLocalPathWithBaseAllowed(candidate, workdir, process.env, platform)) {
    throw new SearchError(
      `${toolName}: local-only mode blocks this Windows share or device path. Use a local path or an allowed UNC host.`,
      'SEARCH_FAILED',
    )
  }
}

/**
 * Run the packaged ripgrep binary with a plain argv vector and return its
 * complete raw stdout. The working directory is the calling agent's session
 * current directory when available, else
 * `process.cwd()`. `exec.signal` is forwarded so the cooperative tool timeout
 * (`@deepseek-ai/dsh-tool-call-timeout-policy`) and caller cancellation terminate the
 * process tree.
 *
 * The spawn is unconfined (a plain `ctx.subprocess` call), so `--no-config`
 * is prepended: a host `RIPGREP_CONFIG_PATH` (or `rg.conf` next to the
 * binary) can otherwise inject `--pre` and make ripgrep execute an arbitrary
 * preprocessor for every matched file. The collect dispositions are the
 * seam's diagnostic-tail shape (no spill files): the tools never read a raw
 * spill path, and truncated stdout fails as `SEARCH_RAW_OUTPUT_OVERFLOW`.
 *
 * Exit semantics belong to the caller: {@link interpretRipgrep} reports the
 * exit status and the stderr excerpt, and fails only for an abort
 * (`SEARCH_ABORTED`), a signal kill (`SEARCH_FAILED`) or unusable raw output
 * (`SEARCH_RAW_OUTPUT_OVERFLOW`); {@link classifySearchRun} then reads the exit
 * status against the parsed results. Both launch-time failure domains are
 * classified: a synchronous throw at spawn CREATION (a NUL in argv, an abort
 * racing the pre-check, a rejected `@vscode/ripgrep` resolution) reports that
 * the command could not start, while a rejection of `handle.done` reports a
 * provider failure without claiming whether execution began. Both become
 * `SEARCH_FAILED` with the original as `cause` unless the caller has aborted,
 * in which case either reports `SEARCH_ABORTED`.
 *
 * @param ctx - the plugin context; execution uses its `subprocess` service.
 * @param exec - the tool-execution context; supplies the owning Agent and the abort signal.
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param argv - the ripgrep arguments (every model value an unquoted argv element; no shell layer exists).
 * @param rawOutputMaxBytes - cap on the complete raw stdout the tool will parse.
 * @param graceMs - the seam's terminate-escalation grace period.
 * @param stderrMaxBytes - cap on the retained stderr diagnostic tail.
 * @param searchPath - optional caller-supplied target path checked before spawning ripgrep.
 * @returns the complete stdout, exit status, raw stderr tail, truncation flag, display excerpt and resolved workdir.
 */
export async function runRipgrep(
  ctx: Context,
  exec: ToolExecution,
  toolName: string,
  argv: readonly string[],
  rawOutputMaxBytes: number,
  graceMs: number,
  stderrMaxBytes: number,
  searchPath?: string,
): Promise<RipgrepRun> {
  checkSearchAbort(toolName, exec.signal)
  assertSearchPathAllowed(toolName, searchPath)
  const workdir = exec.agent === undefined
    ? process.cwd()
    : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  assertSearchPathAllowed(toolName, searchPath, workdir)
  let handle: SubprocessHandle
  try {
    handle = await spawnRipgrep(ctx.subprocess, {
      argv,
      cwd: workdir,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: rawOutputMaxBytes },
        stderr: { maxBytes: stderrMaxBytes },
      },
      graceMs,
      signal: exec.signal,
    } satisfies SubprocessSpawnSpec)
  } catch (error: unknown) {
    checkSearchAbort(toolName, exec.signal, error)
    throw new SearchError(`${toolName} could not start its search command (ripgrep launch failed)`, 'SEARCH_FAILED', { cause: error })
  }
  let outcome: SubprocessOutcome
  try {
    outcome = await handle.done
  } catch (error: unknown) {
    checkSearchAbort(toolName, exec.signal, error)
    throw new SearchError(`${toolName} subprocess failed before reporting an outcome (ripgrep provider failure)`, 'SEARCH_FAILED', { cause: error })
  }
  const stdout = handle.collected.stdout?.readFrom(0)
  const stderr = handle.collected.stderr?.readFrom(0)
  if (stdout === undefined || stderr === undefined) {
    throw new SearchError(`${toolName} search command produced no collected output streams`, 'SEARCH_FAILED')
  }
  const finished: RipgrepOutcome = {
    exitCode: outcome.exitCode, signal: outcome.signal,
    stdout: stdout.text, stdoutTruncated: stdout.lossy, stderr: stderr.text, stderrTruncated: stderr.lossy,
  }
  const discarded = `produced more raw output than the subprocess seam retained within the ${rawOutputMaxBytes}-byte cap`
  return { ...interpretRipgrep(toolName, exec.signal, finished, rawOutputMaxBytes, discarded), workdir, platform: process.platform }
}

/**
 * Map an `rg` output path to its display form: absolute paths inside the
 * resolved workdir become workdir-relative; everything else (relative output,
 * paths outside the workdir) passes through unchanged. Display-only —
 * returned paths are follow-up-readable in co-located workdir/filesystem
 * deployments where both resolve the same workspace (the documented v1
 * deployment requirement).
 *
 * @param path - one path as ripgrep printed it.
 * @param workdir - the resolved workdir the command ran in.
 * @param platform - platform that ran ripgrep, defaulting to the local host.
 * @returns the workdir-relative display path when possible, else `path` unchanged.
 */
export function toWorkdirRelative(path: string, workdir: string, platform: string = process.platform): string {
  const paths = platform === 'win32' ? win32 : posix
  if (!paths.isAbsolute(path)) return path
  const rel = paths.relative(workdir, path)
  if (rel.length === 0) return '.'
  if (paths.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${paths.sep}`)) return path
  return rel
}

/** One parsed match: the file, the 1-based line number, and the (possibly previewed) line text. */
export interface GrepMatch {
  path: string
  lineNumber: number
  line: string
}

/**
 * Bound one matched-line preview to `maxBytes` (UTF-8 boundary preserved) and
 * mark the cut. The cap is a per-line budget fact; the complete line stays in
 * the searched file for `read`.
 *
 * @param line - the matched line text (trailing newline already stripped).
 * @param maxBytes - the preview budget in bytes.
 * @returns the preview, suffixed with ` (line truncated)` when bytes were cut.
 */
export function previewLine(line: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(line)
  const kept = retainer.finish()
  return kept.truncated ? `${kept.text} (line truncated)` : kept.text
}

/**
 * Apply the shared inline cap to a canonical `grep` match list: preview each
 * retained line to `maxLineBytes` and keep the first `maxMatches`. The single
 * retention pass both the model-facing render ({@link module:@deepseek-ai/dsh-tool-fs-search/grep}
 * `formatGrepOutput`) and the search-card projection
 * ({@link module:@deepseek-ai/dsh-tool-fs-search/presentation} `grepSearchMeta`)
 * consume, so text and card never disagree about which matches survived.
 *
 * @param matches - every match the search parsed (the canonical value's matches).
 * @param maxMatches - the inline match cap (the `grepMaxMatches` config).
 * @param maxLineBytes - the per-matched-line preview budget in bytes.
 * @returns the retention outcome over the previewed matches.
 */
export function retainGrepMatches(matches: GrepMatch[], maxMatches: number, maxLineBytes: number): RetainedItems<GrepMatch> {
  const items = matches.slice(0, maxMatches).map(match => ({ ...match, line: previewLine(match.line, maxLineBytes) }))
  const count = matches.length - items.length
  return {
    items, kept: items.length, seen: matches.length, truncated: count > 0,
    omitted: count > 0 ? { kind: 'exact', count } : { kind: 'none' },
  }
}

/**
 * Apply the shared inline cap to a canonical `glob` path list: keep the first
 * `maxResults`. The single retention pass both the model-facing render and the
 * search-card projection consume.
 *
 * @param paths - every path the search discovered (the canonical value's paths).
 * @param maxResults - the inline path cap (the `globMaxResults` config).
 * @returns the retention outcome over the paths.
 */
export function retainGlobPaths(paths: string[], maxResults: number): RetainedItems<string> {
  const retainer = new ItemRetainer<string>({ kind: 'head', maxItems: maxResults })
  for (const path of paths) retainer.push(path)
  return retainer.finish()
}

/**
 * Best-effort save of one COMPLETE formatted search result through
 * `ctx.spillStore.saveText()` — the model-facing recovery path for a capped
 * result. `spillStore` is read with `ctx.get()` (not static inject) because
 * formatted-result spill is optional; the spill owner is the calling agent's
 * session header id and the source is the tool execution identity. A missing
 * backend, a call with no session owner, or a `saveText()` rejection logs a
 * warning and returns `undefined` — the caller keeps the inline result and
 * reports that the complete result could not be saved; search success never
 * turns into `isError` because spill storage is unavailable.
 *
 * @param ctx - the plugin context; `spillStore` is looked up opportunistically.
 * @param exec - the tool-execution context; supplies the owning session, tool name, and call id.
 * @param suggestedName - the backend-sanitized filename hint (e.g. `grep-results.txt`).
 * @param content - complete text or a formatter called once only when an owner and store are available.
 * @returns the saved spill reference, or `undefined` when the result could not be saved.
 */
export async function trySaveFormattedResult(
  ctx: Context,
  exec: ToolExecution,
  suggestedName: string,
  content: string | (() => string),
): Promise<SpillRef | undefined> {
  const sessionId = exec.agent?.session.header.id
  if (sessionId === undefined) {
    ctx.logger.warn(`tool-fs-search: no session owner for ${exec.name} result; complete result not saved`)
    return undefined
  }
  const spillStore = ctx.get('spillStore')
  if (!spillStore) {
    ctx.logger.warn(`tool-fs-search: no ctx.spillStore backend loaded; complete ${exec.name} result not saved`)
    return undefined
  }
  const save: SaveTextSpill = {
    owner: { sessionId },
    source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
    suggestedName,
    content: typeof content === 'string' ? content : content(),
  }
  try {
    return await spillStore.saveText(save)
  } catch (error: unknown) {
    // Best-effort: a storage failure must never fail the search or hide the
    // inline result — the footer reports the unsaved remainder instead.
    ctx.logger.warn(`tool-fs-search: saveText failed for ${exec.name}: ${String(error)}; complete result not saved`)
    return undefined
  }
}
