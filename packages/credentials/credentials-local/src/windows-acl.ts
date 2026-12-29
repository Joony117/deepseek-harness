/**
 * Owner-only Windows permissions for the credentials document: a write that never exposes a value to
 * another account, and the access check made before each read. Accounts are compared as SIDs because
 * Windows localizes their names.
 * @module @deepseek-ai/dsh-credentials-local/windows-acl
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Run one Windows system tool without a shell and return its standard output; a nonzero exit rejects. */
export type SystemToolRunner = (tool: 'icacls' | 'whoami', args: readonly string[]) => Promise<string>

const execFileAsync = promisify(execFile)

/* v8 ignore start -- the System32 tools exist only on Windows; native Windows tests run them. */
const runSystemTool: SystemToolRunner = async (tool, args) => {
  // The absolute path keeps a same-named program earlier on PATH from answering a permission check.
  const program = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', `${tool}.exe`)
  const { stdout } = await execFileAsync(program, [...args], { encoding: 'utf8', windowsHide: true })
  return stdout
}
/* v8 ignore stop */

/** Groups that contain every local or signed-in user, by SID and by the alias SDDL text uses for it. */
const BROAD_PRINCIPALS: ReadonlyMap<string, string> = new Map([
  ['S-1-1-0', 'Everyone'], ['WD', 'Everyone'],
  ['S-1-5-11', 'Authenticated Users'], ['AU', 'Authenticated Users'],
  ['S-1-5-32-545', 'BUILTIN\\Users'], ['BU', 'BUILTIN\\Users'],
])

const BROAD_SIDS = ['*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545']

/**
 * Name the broad groups a security descriptor grants any access to. Deny entries grant nothing.
 * @param sddl - the descriptor's DACL as SDDL text. Text without a DACL counts as open to Everyone,
 *   which is what Windows enforces for a file that has none.
 * @returns the distinct group names, empty when no broad group has access.
 */
export function broadPrincipals(sddl: string): string[] {
  if (!sddl.startsWith('D:') || sddl.includes('NO_ACCESS_CONTROL')) return ['Everyone']
  // (type;flags;rights;object;inherited object;account): the four allow types and their account.
  const accounts = [...sddl.matchAll(/\((?:A|OA|XA|ZA);(?:[^;()]*;){4}([^;()]+)/g)].map(entry => entry[1] as string)
  return [...new Set(accounts.flatMap(account => BROAD_PRINCIPALS.get(account) ?? []))]
}

/** Full control for this user, SYSTEM, and Administrators; `inheritance` prefixes the access of a directory's entries. */
function ownerGrants(userSid: string, inheritance: '' | '(OI)(CI)'): string[] {
  return [userSid, 'S-1-5-18', 'S-1-5-32-544'].map(sid => `*${sid}:${inheritance}F`)
}

async function currentUserSid(run: SystemToolRunner): Promise<string> {
  const sid = /"(S-1-[\d-]+)"/.exec(await run('whoami', ['/user', '/fo', 'csv', '/nh']))?.[1]
  if (sid === undefined) {
    throw new HarnessError('credentials-local: whoami reported no user SID, so the credentials file cannot be made private', 'CREDENTIALS_PERMISSIONS_UNKNOWN')
  }
  return sid
}

/**
 * Check that no broad group can access the credentials document.
 * @param filename - absolute path of the existing document.
 * @param run - runs the system tools; tests replace it.
 * @throws {HarnessError} `CREDENTIALS_NOT_PRIVATE` when a broad group has access; the message holds the command that removes it.
 * @throws the tool's own failure when the permissions cannot be read.
 */
export async function assertPrivateWin32(filename: string, run: SystemToolRunner = runSystemTool): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-credentials-acl-'))
  let saved: string
  try {
    // `icacls` prints localized names; only its saved form carries SIDs.
    const output = join(directory, 'dacl')
    await run('icacls', [filename, '/save', output])
    saved = await readFile(output, 'utf16le')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  // The first line names the file; the second is its descriptor.
  const broad = broadPrincipals(saved.slice(saved.indexOf('\n') + 1))
  if (broad.length === 0) return
  const grants = ownerGrants(await currentUserSid(run), '').map(grant => `"${grant}"`).join(' ')
  throw new HarnessError(
    `credentials-local: ${filename} is accessible beyond its owner (${broad.join(', ')});`
    + ` run icacls "${filename}" /inheritance:r /grant:r ${grants} /remove:g ${BROAD_SIDS.map(sid => `"${sid}"`).join(' ')}`
    + ' before starting again',
    'CREDENTIALS_NOT_PRIVATE',
  )
}

/**
 * Restrict an empty directory, and whatever is created in it later, to this user, SYSTEM, and Administrators.
 * @param directory - absolute path of the directory.
 * @param run - runs the system tools; tests replace it.
 */
export async function restrictDirectoryWin32(directory: string, run: SystemToolRunner = runSystemTool): Promise<void> {
  await run('icacls', [directory, '/inheritance:r', '/grant:r', ...ownerGrants(await currentUserSid(run), '(OI)(CI)')])
}

const TRANSIENT_RENAME_ERRORS: ReadonlySet<string | undefined> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 200, 200, 200, 200]

/** Replace the document, waiting out other software that briefly holds it open. */
async function publish(staged: string, filename: string): Promise<void> {
  for (const delay of RENAME_RETRY_DELAYS_MS) {
    try {
      await rename(staged, filename)
      return
    } catch (error) {
      if (!TRANSIENT_RENAME_ERRORS.has((error as NodeJS.ErrnoException).code)) throw error
    }
    await wait(delay)
  }
  await rename(staged, filename)
}

/**
 * Atomically replace the credentials document with one only this user, SYSTEM, and Administrators can
 * access, whatever the harness home grants. Windows keeps a handle usable after a permission change,
 * so the content is created inside an already private directory instead of being restricted afterwards.
 * @param filename - absolute path of the document; its directory must exist.
 * @param content - the complete next content.
 * @param run - runs the system tools; tests replace it.
 * @throws the tool's or file system's failure; the previous document is then unchanged.
 */
export async function writePrivateWin32(filename: string, content: string, run: SystemToolRunner = runSystemTool): Promise<void> {
  const stage = await mkdtemp(`${filename}.`)
  try {
    await restrictDirectoryWin32(stage, run)
    const staged = join(stage, basename(filename))
    await writeFile(staged, content, { flag: 'wx' })
    // Keep the entries as the file's own, so a later change to the harness home's permissions cannot widen them.
    await run('icacls', [staged, '/inheritance:d'])
    await publish(staged, filename)
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      // Other software can still hold the private staging directory; that must not report a published document as failed.
      void error
    })
  }
}
