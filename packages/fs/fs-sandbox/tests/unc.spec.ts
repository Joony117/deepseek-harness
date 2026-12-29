/** Block UNC servers without issuing an SMB request on any test host. */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { FsError, FsTargetKey, type FsTarget } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as credentials from '../src/credentials.ts'
import * as containment from '../src/containment.ts'
import { assertUncAllowed } from '../src/unc.ts'

const lookup = vi.hoisted(() => vi.fn(() => { throw new Error('Unexpected filesystem access') }))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  realpath: lookup, lstat: lookup, stat: lookup, readFile: lookup, readdir: lookup, open: lookup,
  mkdir: lookup, chmod: lookup, link: lookup, rename: lookup, rm: lookup, writeFile: lookup,
}))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  realpathSync: Object.assign(() => lookup(), { native: lookup }),
  statSync: lookup, readdirSync: lookup, createReadStream: lookup,
}))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), platform: () => 'win32',
}))

const workspace = '/workspace'
const remote = String.raw`\\nonexistent-remote.invalid\share\a.txt`
const denied = { name: 'FsError', code: 'FS_SANDBOX_DENIED' }

function target(displayPath: string, key = displayPath): FsTarget {
  return { displayPath, targetKey: FsTargetKey(key) }
}

async function boot(mode: SandboxMode, cwd = workspace): Promise<SandboxedFileSystem> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: workspace })
  await ctx.plugin(SandboxedFileSystem, { cwd })
  return ctx.fs as SandboxedFileSystem
}

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', undefined)
  lookup.mockClear()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('Windows shares under %s', (mode) => {
  it.each([
    remote, '//nonexistent-remote.invalid/share/a.txt', String.raw`\\?\UNC\nonexistent-remote.invalid\share\a.txt`,
    '//?/uNc/nonexistent-remote.invalid/share/a.txt', String.raw`\\192.0.2.10\share\a.txt`,
    String.raw`\??\UNC\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\??\GLOBALROOT\Device\Mup\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\\.\UNC\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\\?\GLOBALROOT\Device\Mup\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\\?\Global\UNC\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\\.\C:\..\UNC\nonexistent-remote.invalid\C$\a.txt`,
    String.raw`\\localhost%.attacker.test\share\a.txt`,
    '//node.localhost/share/a',
    String.raw`\\?\UNC\localhost/.attacker.invalid\share\a.txt`,
    '//?/UNC/localhost/share/a',
  ])('denies %s before resolving either operand or inspecting the filesystem', async (path) => {
    const fs = await boot(mode)
    const resolve = vi.spyOn(LocalFileSystem.prototype, 'resolve')
    const lstat = vi.spyOn(LocalFileSystem.prototype, 'lstat')
    const stat = vi.spyOn(LocalFileSystem.prototype, 'stat')
    const file = target(path)
    const local = target('C:/workspace/file.txt')
    const edit = { oldString: 'a', newString: 'b', replaceAll: false }
    const operations = [
      () => fs.resolve(path), () => fs.lstat(path), () => fs.stat(file),
      () => fs.watch(file, () => {}, new AbortController().signal),
      () => fs.readText(file), () => fs.streamText(file), () => fs.readBytes(file, undefined, 10),
      () => fs.readByteRange(file, { offset: 0, length: 1 }), () => fs.listDir(file),
      () => fs.writeText(file, 'b'), () => fs.writeBytes(file, new Uint8Array([1])),
      () => fs.editText(file, edit), () => fs.patchText(file, []), () => fs.deleteFile(file),
      () => fs.moveFile(file, local, {}), () => fs.moveFile(local, file, {}),
    ]
    for (const operation of operations) await expect(operation()).rejects.toMatchObject(denied)
    expect(resolve).not.toHaveBeenCalled()
    expect(lstat).not.toHaveBeenCalled()
    expect(stat).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
  })
})

it('checks the requested and canonical spelling even with the credential override', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_ALLOW_CREDENTIAL_FILE_READ', '1')
  const fs = await boot('danger-full-access')
  const local = 'C:/workspace/local.txt'
  for (const file of [target(local, remote), target(remote, local)]) {
    await expect(fs.readText(file)).rejects.toMatchObject(denied)
    await expect(fs.writeText(file, 'b')).rejects.toMatchObject(denied)
    await expect(fs.stat(file)).rejects.toMatchObject(denied)
  }
  expect(lookup).not.toHaveBeenCalled()
})

it('rejects a remote canonical target returned for a local spelling before reading it', async () => {
  const fs = await boot('workspace-write')
  const local = 'C:/workspace/link.txt'
  vi.spyOn(LocalFileSystem.prototype, 'resolve').mockResolvedValue(target(local, remote))
  const read = vi.spyOn(LocalFileSystem.prototype, 'readText')
  await expect(fs.readText(target(local))).rejects.toMatchObject(denied)
  expect(read).not.toHaveBeenCalled()
  expect(lookup).not.toHaveBeenCalled()
})

it('refuses a relative path under a remote working directory and a remote write grant before lookup', async () => {
  const fs = await boot('workspace-write', remote)
  const local = target('C:/workspace/file.txt')
  await expect(fs.resolve('child')).rejects.toMatchObject(denied)
  await expect(fs.lstat('child', { cwd: remote })).rejects.toMatchObject(denied)
  await expect(fs.writeText(local, 'b', undefined, undefined, {
    mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: [remote],
  })).rejects.toMatchObject(denied)
  expect(lookup).not.toHaveBeenCalled()
})

it.each([
  String.raw`\\?\C:\dir\a.txt`, String.raw`\\.\nul`, String.raw`\\wsl.localhost\Ubuntu\home`,
  String.raw`\\WsL$\Ubuntu\home`, '//LOCALHOST/share/a',
  '//127.0.0.1/share/a', '//127.123.4.5/share/a', '//::1/share/a', String.raw`\\?\UNC\localhost\share\a`,
])('passes %s through to the normal resolver', async (path) => {
  const fs = await boot('workspace-write')
  const result = target(path)
  const resolve = vi.spyOn(LocalFileSystem.prototype, 'resolve').mockResolvedValue(result)
  expect(await fs.resolve(path)).toBe(result)
  expect(resolve).toHaveBeenCalledOnce()
})

it('checks UNC hosts without a port and observes host grants and opt-out at each call', async () => {
  const fs = await boot('danger-full-access')
  const resolve = vi.spyOn(LocalFileSystem.prototype, 'resolve').mockResolvedValue(target(remote))
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'nonexistent-remote.invalid:8443')
  await expect(fs.resolve(remote)).rejects.toMatchObject(denied)
  expect(resolve).not.toHaveBeenCalled()
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'nonexistent-remote.invalid')
  expect(await fs.resolve(remote)).toEqual(target(remote))
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  expect(await fs.resolve(remote)).toEqual(target(remote))
  expect(resolve).toHaveBeenCalledTimes(2)
})

it('keeps credential and workspace checks on permitted shares', async () => {
  const fs = await boot('workspace-write')
  const file = target('//localhost/share/a')
  vi.spyOn(LocalFileSystem.prototype, 'resolve').mockResolvedValue(file)
  const credential = vi.spyOn(credentials, 'isCredentialPath').mockResolvedValueOnce(true).mockResolvedValue(false)
  const contained = vi.spyOn(containment, 'isPathUnder').mockResolvedValue(false)
  await expect(fs.readText(file)).rejects.toMatchObject(denied)
  expect(credential).toHaveBeenCalledWith(new Set([file.displayPath]), 'harness-and-host')
  await expect(fs.writeText(file, 'b')).rejects.toMatchObject(denied)
  expect(contained).toHaveBeenCalled()
})

it('leaves POSIX double slashes alone and checks mixed separators on Windows', () => {
  const mixed = String.raw`\\?\UNC/nonexistent-remote.invalid\share/a.txt`
  expect(() => { assertUncAllowed('//server/share', undefined, 'linux') }).not.toThrow()
  expect(() => { assertUncAllowed(mixed, undefined, 'win32') }).toThrow(FsError)
})
