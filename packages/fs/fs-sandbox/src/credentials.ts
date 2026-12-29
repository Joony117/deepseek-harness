/**
 * Decides whether a path the model chose names one of this host's credential files.
 * @module @deepseek-ai/dsh-fs-sandbox/credentials
 */

import { basename } from 'node:path'
import { CREDENTIALS_DOCUMENT_NAME, credentialPaths } from '@deepseek-ai/dsh-util-bwrap'
import { isPathUnderAny } from './containment.ts'

/** Whose credentials to match: the harness's own files, or those plus other tools' files under the OS home. */
export type CredentialScope = 'harness' | 'harness-and-host'

/**
 * Test the spellings of one file against the host's credential locations. Containment compares filesystem
 * identity as well as spelling, so a hard link, a Windows 8.3 name, or different casing matches too.
 * @param spellings - absolute paths of the file, such as the requested path and the one its links lead to.
 * @param scope - whose credentials to match.
 * @returns whether any spelling is a credential file, a credential directory, or an entry below one.
 * @throws FsError when an existing path on the way cannot be inspected, coded by the Node errno.
 */
export async function isCredentialPath(spellings: ReadonlySet<string>, scope: CredentialScope): Promise<boolean> {
  const { dshHomes, harness, host } = credentialPaths()
  const locations = scope === 'harness' ? harness : [...harness, ...host]
  for (const path of spellings) {
    if (await isPathUnderAny(path, locations)) return true
    // A credentials document or its backup in a directory below the home, such as a profile's.
    if (basename(path).toLowerCase().startsWith(CREDENTIALS_DOCUMENT_NAME) && await isPathUnderAny(path, dshHomes)) return true
  }
  return false
}
