/**
 * Bubblewrap (`bwrap`) argument builders and stderr diagnostics for running a
 * command under one file-effect {@link SandboxPolicy}.
 *
 * @module @deepseek-ai/dsh-util-bwrap
 */

import { statSync } from 'node:fs'
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import type { RunnerFailureRule, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { credentialPaths } from './credential-paths.ts'

export { CREDENTIALS_DOCUMENT_NAME, credentialPaths } from './credential-paths.ts'
export type { CredentialPaths } from './credential-paths.ts'

/** The Bubblewrap executable, resolved through `PATH`. */
const BWRAP_PROGRAM = 'bwrap'

/**
 * Case-insensitive stderr substrings produced by a file effect that the
 * profile's read-only binds deny (the `EROFS` text).
 */
export const BWRAP_DENIAL_SIGNATURES: readonly string[] = ['read-only file system']

/**
 * Bubblewrap's fatal diagnostic prefix. The rule has no exit-code gate because
 * Bubblewrap does not reserve an exit status for its own failures.
 */
export const BWRAP_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [{ fatalSignatures: ['bwrap: '] }]

/** Mounts that hide one credential path; none when it is absent, unreachable, or a special file such as `/dev/null`. */
function credentialMask(path: string): string[] {
  let info
  try {
    info = statSync(path)
  } catch (error) {
    // The confined command runs as this same user, so it cannot reach the path either.
    void error
    return []
  }
  // Read-only, so a tool that writes a key there is denied instead of losing it with the mount.
  if (info.isDirectory()) return ['--tmpfs', path, '--remount-ro', path]
  return info.isFile() ? ['--ro-bind', '/dev/null', path] : []
}

/**
 * Build the Bubblewrap profile arguments for one file-effect policy: a
 * read-only host root whose {@link credentialPaths} are hidden, a fresh `/dev`, and
 * `/proc` from a private PID namespace, with the sandbox ending when its parent
 * exits. `workspace-write` adds an ephemeral `/tmp` and a writable bind for each
 * canonical workspace-owned root. Those binds come after the credential mounts, so
 * a credential path inside a writable root stays readable.
 * @param policy - file-effect policy to express as Bubblewrap mounts.
 * @returns profile arguments before the trailing `--` separator and command argv.
 * @throws {SandboxInvalidRootError} A `workspace-write` extra root cannot be
 *   inspected, is not a directory, or uses a symlink.
 */
export function bwrapProfileArgs(policy: SandboxPolicy): string[] {
  const { harness, host } = credentialPaths()
  const args = [
    '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent',
    ...[...harness, ...host].flatMap(credentialMask),
  ]
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    for (const root of workspaceWritableRoots(policy)) args.push('--bind', root, root)
  }
  return args
}

/**
 * Build the Bubblewrap runner invocation for one file-effect policy.
 * @param policy - file-effect policy to express as Bubblewrap mounts.
 * @returns the `bwrap` program and {@link bwrapProfileArgs}, before the
 *   trailing `--` separator and command argv.
 * @throws {SandboxInvalidRootError} A `workspace-write` extra root cannot be
 *   inspected, is not a directory, or uses a symlink.
 */
export function bwrapRunnerArgv(policy: SandboxPolicy): string[] {
  return [BWRAP_PROGRAM, ...bwrapProfileArgs(policy)]
}
