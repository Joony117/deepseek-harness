/**
 * Host paths that hold credentials. The Bubblewrap mounts, the Seatbelt profile and the filesystem
 * tool fence all deny reads of this one list.
 *
 * @module @deepseek-ai/dsh-util-bwrap/credential-paths
 */

import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { defaultDshHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'

/** Name of the harness credentials document; its backups and staging entries start with the same text. */
export const CREDENTIALS_DOCUMENT_NAME = '.credentials.yaml'

/** Credential files and directories of other tools, relative to the OS home. */
const HOST_CREDENTIALS = [
  '.ssh', '.aws', '.gnupg', '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc',
  '.docker/config.json', '.kube/config',
]

/** Canonical credential locations of this host. A directory stands for everything below it, and a listed path may not exist. */
export interface CredentialPaths {
  /** The resolved harness home and the default one, which can still hold credentials after `$DSH_HOME` moved. */
  readonly dshHomes: readonly string[]
  /** `.env`, the credentials document, and the document's backups and staging entries directly inside those homes. */
  readonly harness: readonly string[]
  /** Credentials of other tools under the OS home, such as `~/.ssh` and `~/.netrc`. */
  readonly host: readonly string[]
}

/** The canonical home a resolver names, or none for an account without a usable home. */
function homeOf(resolveHome: () => string): string[] {
  try {
    const home = resolveHome()
    return isAbsolute(home) ? [canonicalPath(home)] : []
  } catch (error) {
    // `os.homedir()` throws for a user id without a password entry; such an account keeps nothing in a home.
    void error
    return []
  }
}

/** The names in one directory; a missing or unreadable directory has none to protect. */
function namesIn(directory: string): string[] {
  try {
    return readdirSync(directory)
  } catch (error) {
    // The confined command runs as this same user, so it cannot list the directory either.
    void error
    return []
  }
}

/**
 * Locate this host's credential files and directories. The result follows the current environment and
 * file system, so callers derive it for each operation instead of keeping it.
 * @returns the canonical harness and host credential locations.
 */
export function credentialPaths(): CredentialPaths {
  const dshHomes = [...new Set([...homeOf(() => resolveDshHome()), ...homeOf(defaultDshHome)])]
  const harness = dshHomes.flatMap(home => [
    '.env',
    CREDENTIALS_DOCUMENT_NAME,
    ...namesIn(home).filter(name => name.toLowerCase().startsWith(CREDENTIALS_DOCUMENT_NAME)),
  ].map(name => canonicalPath(join(home, name))))
  const host = homeOf(homedir).flatMap(home => HOST_CREDENTIALS.map(name => canonicalPath(join(home, name))))
  return { dshHomes, harness: [...new Set(harness)], host }
}
