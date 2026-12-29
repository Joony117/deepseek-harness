/**
 * Checks Windows UNC hosts before filesystem access, protects credential files and confines
 * mutations to the per-call policy. Rechecking the canonical target narrows the ancestor symlink
 * race but cannot isolate untrusted code.
 * @see [Threat model](../README.md#threat-model)
 * @module @deepseek-ai/dsh-fs-sandbox
 */

import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { Config as LocalConfig } from '@deepseek-ai/dsh-fs-local'
import { FsError } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome, FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome, FsPathInfo,
  FsTarget, FsVersion, FsWriteBytesOutcome, FsWriteIntent, FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { isPathUnder } from './containment.ts'
import { isCredentialPath } from './credentials.ts'
import { assertUncAllowed } from './unc.ts'

function checkTargetHost(target: FsTarget): void {
  assertUncAllowed(target.displayPath)
  if (target.targetKey !== target.displayPath) assertUncAllowed(target.targetKey)
}

/** Set to `1` to let `danger-full-access` read the harness's own credential files. */
const ALLOW_CREDENTIAL_READ_ENV = 'DSH_ALLOW_CREDENTIAL_FILE_READ'

/**
 * Plugin config: the local backend's knobs verbatim (`cwd` resolution default
 * and `diffBasisMaxBytes` overwrite-presentation bound). The sandbox default
 * (mode + `workspace-write` fallback root) is NOT here — `ctx.sandboxPolicy`
 * resolves each calling session for every enforcing capability.
 */
export type Config = LocalConfig

/**
 * Sandbox-enforcing filesystem backend. Registers as `ctx.fs` (loading it
 * INSTEAD OF `dsh-fs-local`, together with a `ctx.sandboxPolicy`, is the whole
 * swap — the model-facing tools are untouched). Its configured default mode is
 * the capability fact exposed by {@link sandboxMode}; `dsh-tool-fs` resolves
 * each session's mode and cwd into a policy for every mutation, while an
 * approved escalation may stamp a strictly wider mode for one call.
 */
export class SandboxedFileSystem extends LocalFileSystem {
  static inject = ['sandboxPolicy']

  private readonly defaultMode: SandboxMode
  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    this.defaultMode = ctx.sandboxPolicy.defaultMode
  }

  /** The deployment default mode — the capability fact the tool layer reads to advertise escalation. */
  override get sandboxMode(): SandboxMode {
    return this.defaultMode
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    assertUncAllowed(path, opts?.cwd ?? this.config.cwd)
    const target = await super.resolve(path, opts)
    checkTargetHost(target)
    return target
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    assertUncAllowed(path, opts?.cwd ?? this.config.cwd)
    return super.lstat(path, opts, signal)
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    checkTargetHost(target)
    return super.stat(target, signal)
  }

  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    checkTargetHost(target)
    return super.watch(target, changed, signal)
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return super.readText(await this.readableTarget(target, signal), signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return super.streamText(await this.readableTarget(target, signal), signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return super.readBytes(await this.readableTarget(target, signal), signal, maxBytes)
  }

  override async readByteRange(
    target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return super.readByteRange(await this.readableTarget(target, signal), range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return super.listDir(await this.readableTarget(target, signal), signal)
  }

  /**
   * Fence the write by the per-call policy, then delegate to the inherited
   * atomic write. See {@link checkedTarget}.
   * @param target - the resolved target to write.
   * @param content - the full new file content.
   * @param expected - the write intent guarding the write; omit for unconditional.
   * @param signal - aborts before atomic publication takes effect.
   * @param sandboxPolicy - the per-call mode and workspace root; omit to use
   *   the deployment fallback.
   * @returns the write outcome from the inherited backend.
   */
  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    return super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal)
  }

  /**
   * Fence the byte write by the per-call policy, then delegate to the inherited
   * atomic write. See {@link checkedTarget}.
   * @param target - the resolved target to write.
   * @param data - the exact bytes to store.
   * @param expected - the write intent guarding the write; omit for unconditional.
   * @param signal - aborts before atomic publication takes effect.
   * @param sandboxPolicy - the per-call mode and workspace root; omit to use
   *   the deployment fallback.
   * @returns the write outcome from the inherited backend.
   */
  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    return super.writeBytes(await this.checkedTarget(target, sandboxPolicy), data, expected, signal)
  }

  /**
   * Fence the edit by the per-call policy, then delegate to the inherited
   * atomic edit. See {@link checkedTarget}.
   * @param target - the resolved target to edit.
   * @param edit - the literal search/replace request.
   * @param expected - the version guard; omit for an unconditional edit.
   * @param signal - aborts before atomic publication takes effect.
   * @param sandboxPolicy - the per-call mode and workspace root; omit to use
   *   the deployment fallback.
   * @returns the edit outcome from the inherited backend.
   */
  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return super.editText(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal)
  }

  /**
   * Fence the mutation before delegating to the local provider.
   * @param sandboxPolicy - per-call mode and workspace root; omit for the deployment fallback.
   */
  override async patchText(
    target: FsTarget, hunks: Parameters<LocalFileSystem['patchText']>[1], expected?: { version: FsVersion },
    signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return super.patchText(await this.checkedTarget(target, sandboxPolicy), hunks, expected, signal)
  }

  /**
   * Fence the mutation before delegating to the local provider.
   * @param sandboxPolicy - per-call mode and workspace root; omit for the deployment fallback.
   */
  override async deleteFile(
    target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    return super.deleteFile(await this.checkedTarget(target, sandboxPolicy), expected, signal)
  }

  /**
   * Fence the mutation before delegating to the local provider.
   * @param sandboxPolicy - per-call mode and workspace root; omit for the deployment fallback.
   */
  override async moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<LocalFileSystem['moveFile']>[2],
    signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    // Reject a blocked destination before even looking up the source.
    checkTargetHost(destination)
    const checkedSource = await this.checkedTarget(source, sandboxPolicy)
    const checkedDestination = await this.checkedTarget(destination, sandboxPolicy)
    return super.moveFile(checkedSource, checkedDestination, options, signal)
  }

  /**
   * Read the exact target returned by this check. Reads carry no per-call policy, so the deployment
   * default mode decides which credential files are refused.
   */
  private readableTarget(target: FsTarget, signal?: AbortSignal): Promise<FsTarget> {
    checkTargetHost(target)
    return this.withoutCredentials(target, this.defaultMode, 'read', signal)
  }

  /**
   * Resolve the target again and refuse a credential file with FS_SANDBOX_DENIED. Both spellings count:
   * the requested one catches a link kept inside a credential directory, the canonical one a link to it.
   */
  private async withoutCredentials(
    target: FsTarget, mode: SandboxMode, verb: 'read' | 'write', signal?: AbortSignal,
  ): Promise<FsTarget> {
    const unconfined = mode === 'danger-full-access'
    if (unconfined && process.env[ALLOW_CREDENTIAL_READ_ENV] === '1') return target
    const fresh = await this.resolve(target.displayPath, signal === undefined ? {} : { signal })
    const spellings = new Set([fresh.targetKey, target.displayPath])
    if (await isCredentialPath(spellings, unconfined ? 'harness' : 'harness-and-host')) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": credential file access denied under ${mode} mode`, 'FS_SANDBOX_DENIED')
    }
    return fresh
  }

  /**
   * Mutate the exact target returned by this check. Every confining mode resolves the target again
   * immediately before use to narrow the symlink race. Credential files are refused here too, because
   * a mutation returns the previous content and a move copies it. Refusal raises FS_SANDBOX_DENIED.
   */
  private async checkedTarget(target: FsTarget, sandboxPolicy?: SandboxExecutionPolicy): Promise<FsTarget> {
    checkTargetHost(target)
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    const { mode } = policy
    if (mode === 'read-only') {
      throw new FsError(`cannot write "${target.displayPath}": file access denied under read-only mode`, 'FS_SANDBOX_DENIED')
    }
    if (mode === 'workspace-write') {
      // writableRoots canonicalizes grants with synchronous filesystem calls.
      assertUncAllowed(policy.workspaceRoot)
      for (const root of policy.additionalWritableRoots ?? []) assertUncAllowed(root)
      assertUncAllowed(tmpdir())
    }
    // Containment below uses this FRESH canonical path (catches a symlink ancestor swapped since the
    // tool resolved this target), and the mutation delegates with it — never the stale one.
    const fresh = await this.withoutCredentials(target, mode, 'write')
    if (mode === 'danger-full-access') return fresh
    let contained = false
    for (const root of writableRoots(policy)) {
      if (await isPathUnder(fresh.targetKey, root)) {
        contained = true
        break
      }
    }
    if (!contained) {
      throw new FsError(`cannot write "${target.displayPath}": file access denied under workspace-write mode`, 'FS_SANDBOX_DENIED')
    }
    return fresh
  }
}

export default SandboxedFileSystem
