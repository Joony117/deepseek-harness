/**
 * The credential fence on a real filesystem: which files each mode refuses, the links and spellings that
 * lead to them, the mutations that would return or copy their content, and the files that stay readable.
 * The OS home and the harness home are disposable directories.
 */

import { existsSync, realpathSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

const account = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => account.home }))

const SECRET = 'secret\n'
const DENIED = { code: 'FS_SANDBOX_DENIED' }

let base: string
let home: string
let dshHome: string
let workspace: string
let ctx: Context
let fs: SandboxedFileSystem

/** Create one file with its parents. */
async function put(path: string, text = SECRET): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}

async function boot(mode: SandboxMode): Promise<void> {
  ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: workspace })
  await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  fs = ctx.fs as SandboxedFileSystem
}

async function read(path: string): Promise<string> {
  return fs.readText(await fs.resolve(path))
}

beforeEach(async () => {
  // Inside the temp grant, so workspace-write containment alone would allow every path here.
  base = realpathSync.native(await mkdtemp(join(tmpdir(), 'dsh-fssbx-cred-')))
  home = join(base, 'home')
  dshHome = join(base, 'harness')
  workspace = join(base, 'ws')
  for (const directory of [home, dshHome, workspace]) await mkdir(directory)
  account.home = home
  vi.stubEnv('DSH_HOME', dshHome)
  vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await ctx.fiber.dispose()
  await rm(base, { recursive: true, force: true })
})

describe.each(['read-only', 'workspace-write'] as const)('credential reads under %s', (mode) => {
  beforeEach(() => boot(mode))

  it.each([
    '.credentials.yaml', '.env', '.credentials.yaml.bak-1786000000000', 'profiles/work/.credentials.yaml',
  ])('refuses the harness file %s', async (name) => {
    await expect(read(await put(join(dshHome, name)))).rejects.toMatchObject(DENIED)
    await expect(read(await put(join(home, '.dsh', name)))).rejects.toMatchObject(DENIED)
  })

  it.each([
    '.ssh/id_ed25519', '.ssh/config', '.aws/credentials', '.aws/config', '.aws/sso/cache/token.json', '.gnupg/private-keys-v1.d/a.key',
    '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc', '.docker/config.json', '.kube/config',
  ])('refuses the host file ~/%s', async (name) => {
    await expect(read(await put(join(home, name)))).rejects.toMatchObject(DENIED)
  })

  it('refuses every operation that returns content or names, and still reports metadata', async () => {
    const path = await put(join(home, '.ssh', 'id_rsa'))
    const target = await fs.resolve(path)
    await expect(fs.readText(target)).rejects.toMatchObject(DENIED)
    await expect(fs.streamText(target)).rejects.toMatchObject(DENIED)
    await expect(fs.readBytes(target, undefined, 100)).rejects.toMatchObject(DENIED)
    await expect(fs.readByteRange(target, { offset: 0, length: 3 })).rejects.toMatchObject(DENIED)
    await expect(fs.listDir(await fs.resolve(join(home, '.ssh')))).rejects.toMatchObject(DENIED)
    expect(await fs.stat(target)).toMatchObject({ type: 'file' })
  })

  it('refuses links in the workspace that lead to a credential file', async () => {
    const document = await put(join(dshHome, '.credentials.yaml'))
    await put(join(home, '.ssh', 'id_rsa'))
    await symlink(document, join(workspace, 'notes.txt'), 'file')
    await symlink(join(home, '.ssh'), join(workspace, 'keys'), 'junction')
    await symlink(dshHome, join(workspace, 'harness'), 'junction')
    await link(document, join(workspace, 'hard.txt'))
    await symlink(await put(join(dshHome, 'profiles', 'work', '.credentials.yaml')), join(workspace, 'profile.txt'), 'file')
    for (const name of ['notes.txt', 'profile.txt', 'keys/id_rsa', 'harness/.credentials.yaml', 'hard.txt']) {
      await expect(read(join(workspace, name)), name).rejects.toMatchObject(DENIED)
    }
  })

  it('refuses a credential file that is itself a link to an ordinary place', async () => {
    const stored = await put(join(home, 'dotfiles', 'aws-credentials'))
    await mkdir(join(home, '.aws'))
    await symlink(stored, join(home, '.aws', 'credentials'), 'file')
    await expect(read(join(home, '.aws', 'credentials'))).rejects.toMatchObject(DENIED)
  })

  it('refuses a target whose directory became a link to credentials after it was resolved', async () => {
    await put(join(home, '.ssh', 'id_rsa'))
    const target = await fs.resolve(await put(join(workspace, 'keys', 'id_rsa'), 'harmless'))
    await rename(join(workspace, 'keys'), join(workspace, 'old'))
    await symlink(join(home, '.ssh'), join(workspace, 'keys'), 'junction')
    await expect(fs.readText(target)).rejects.toMatchObject(DENIED)
  })

  it.runIf(process.platform === 'win32')('refuses other Windows spellings of a credential file', async () => {
    const document = await put(join(dshHome, '.credentials.yaml'))
    const env = await put(join(dshHome, '.env'))
    await put(join(home, '.ssh', 'id_rsa'))
    for (const path of [
      document.toUpperCase(), env.toUpperCase(), `${env}::$DATA`, `${document}::$DATA`, join(home, '.SSH', 'ID_RSA'),
    ]) {
      await expect(read(path), path).rejects.toMatchObject(DENIED)
    }
  })

  it('keeps ordinary files readable, including look-alikes outside the credential locations', async () => {
    for (const path of [
      join(workspace, '.env.example'), join(workspace, '.env'), join(workspace, '.npmrc'), join(workspace, 'src', 'index.ts'),
      join(workspace, '.credentials.yaml'), join(dshHome, 'settings.yaml'), join(dshHome, '.env.example'),
      join(home, '.sshrc'), join(home, '.docker', 'daemon.json'),
    ]) {
      expect(await read(await put(path, 'open')), path).toBe('open')
    }
    const names = (await fs.listDir(await fs.resolve(dshHome))).map(entry => entry.name)
    expect(names).toContain('settings.yaml')
  })

  it('keeps ordinary files readable when a credential location cannot be inspected', async () => {
    const loop = join(home, '.netrc')
    await symlink(loop, loop, 'file')
    expect(await read(await put(join(workspace, 'file.txt'), 'open'))).toBe('open')
  })

  it('keeps an aborted read an abort', async () => {
    const target = await fs.resolve(await put(join(workspace, 'file.txt')))
    await expect(fs.readText(target, AbortSignal.abort())).rejects.toMatchObject({ code: 'FS_ABORTED' })
  })
})

describe('credential access under danger-full-access', () => {
  beforeEach(() => boot('danger-full-access'))

  it('refuses the harness files and reads the host files', async () => {
    const document = await put(join(dshHome, '.credentials.yaml'))
    await symlink(document, join(workspace, 'notes.txt'), 'file')
    await expect(read(document)).rejects.toMatchObject(DENIED)
    await expect(read(await put(join(dshHome, '.env')))).rejects.toMatchObject(DENIED)
    await expect(read(join(workspace, 'notes.txt'))).rejects.toMatchObject(DENIED)
    expect(await read(await put(join(home, '.npmrc')))).toBe(SECRET)
  })

  it('reads the harness files only when DSH_ALLOW_CREDENTIAL_FILE_READ is exactly 1', async () => {
    const document = await put(join(dshHome, '.credentials.yaml'))
    vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', 'true')
    await expect(read(document)).rejects.toMatchObject(DENIED)
    vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', '1')
    expect(await read(document)).toBe(SECRET)
  })
})

it('ignores DSH_ALLOW_CREDENTIAL_FILE_READ in a confining mode', async () => {
  await boot('workspace-write')
  vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', '1')
  await expect(read(await put(join(dshHome, '.credentials.yaml')))).rejects.toMatchObject(DENIED)
})

describe.each(['workspace-write', 'danger-full-access'] as const)('credential mutations under %s', (mode) => {
  it('refuses each mutation, because its result holds the previous content or a copy of it', async () => {
    await boot(mode)
    const path = await put(join(dshHome, '.credentials.yaml'))
    const document = await fs.resolve(path)
    const copy = await fs.resolve(join(workspace, 'copy.txt'))
    await expect(fs.writeText(document, 'x')).rejects.toMatchObject(DENIED)
    await expect(fs.writeBytes(document, new Uint8Array([1]))).rejects.toMatchObject(DENIED)
    await expect(fs.editText(document, { oldString: 'secret', newString: 'x', replaceAll: false })).rejects.toMatchObject(DENIED)
    await expect(fs.patchText(document, [])).rejects.toMatchObject(DENIED)
    await expect(fs.deleteFile(document)).rejects.toMatchObject(DENIED)
    await expect(fs.moveFile(document, copy, {})).rejects.toMatchObject(DENIED)
    expect(await readFile(path, 'utf8')).toBe(SECRET)
    expect(existsSync(join(workspace, 'copy.txt'))).toBe(false)
  })
})
