/** Disposable directories whose files start private on every platform, for tests that seed a credentials document. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { restrictDirectoryWin32 } from '../src/windows-acl.ts'

let root: Promise<string> | undefined

/** Create the one restricted directory a test file's directories inherit their access list from. */
async function createRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-cred-private-'))
  if (process.platform === 'win32') await restrictDirectoryWin32(directory)
  return directory
}

afterAll(async () => {
  if (root !== undefined) await rm(await root, { recursive: true, force: true })
})

/**
 * Create a temporary directory. On Windows a plain `writeFile` takes its access list from the directory, and
 * a relocated temp root can grant every signed-in user, so the directory lies in a private one.
 * @param prefix - start of the directory name.
 * @returns the absolute path; the caller may remove it, and it is removed after the test file.
 */
export async function privateTempDir(prefix: string): Promise<string> {
  root ??= createRoot()
  return mkdtemp(join(await root, prefix))
}
