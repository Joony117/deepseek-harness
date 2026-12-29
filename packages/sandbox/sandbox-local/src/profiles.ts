/**
 * Internal Landlock and Seatbelt profile builders for the local sandbox
 * provider; `@deepseek-ai/dsh-util-bwrap` builds the bwrap profile.
 *
 * @module @deepseek-ai/dsh-sandbox-local/profiles
 */

import { grantArgs as landlockGrantArgs } from '@deepseek-ai/node-addon-system/landlock-run'
import { workspaceWritableRoots, writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { credentialPaths } from '@deepseek-ai/dsh-util-bwrap'

/**
 * Build the Landlock launcher grants for one file-effect policy. Credential files stay readable:
 * a Landlock rule grants a whole tree and cannot subtract a path from it.
 * @see [Landlock and credential reads](../README.md#landlock-and-credential-reads)
 * @param policy - file-effect policy to express as Landlock allow-list grants.
 * @returns launcher grant arguments before the trailing separator and command argv.
 */
export function landlockProfileArgs(policy: SandboxPolicy): string[] {
  const readWrite = ['/dev/null']
  if (policy.mode === 'workspace-write') {
    readWrite.push('/tmp', ...workspaceWritableRoots(policy))
  }
  return landlockGrantArgs({ readOnly: ['/'], readWrite })
}

/** Quote one path as an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the sandbox-exec arguments and SBPL profile for one policy. The
 * workspace-owned writable roots (workspace plus explicit extra directories)
 * come from the shared {@link writableRoots} helper (canonical, deduplicated)
 * so the Seatbelt grant and the in-process fs fence
 * (`@deepseek-ai/dsh-fs-sandbox`) can never drift apart; the helper adds the
 * documented Seatbelt temp areas. The last rule denies reads of the host's {@link credentialPaths}
 * in both modes: the last matching Seatbelt rule decides, so no earlier grant reopens them.
 * @param policy - file-effect policy to express as an SBPL profile.
 * @returns sandbox-exec arguments before the trailing separator and command argv.
 */
export function seatbeltProfileArgs(policy: SandboxPolicy): string[] {
  const forms = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbplString('/dev/null')}))`]
  const roots = writableRoots(policy)
  if (roots.length > 0) {
    forms.push(`(allow file-write* ${roots.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
  }
  const { harness, host } = credentialPaths()
  const credentials = [...harness, ...host]
  // A deny rule without a path would match every read.
  if (credentials.length > 0) {
    forms.push(`(deny file-read* ${credentials.map(path => `(subpath ${sbplString(path)})`).join(' ')})`)
  }
  return ['-p', forms.join(' ')]
}
