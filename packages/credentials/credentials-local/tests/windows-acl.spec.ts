/**
 * Owner-only Windows permissions. The descriptor rules and the tool calls run on every platform through a
 * stand-in for the system tools; the native cases create, widen, and check real files on Windows.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '../src/index.ts'
import { assertPrivateWin32, broadPrincipals, restrictDirectoryWin32, writePrivateWin32 } from '../src/windows-acl.ts'
import type { SystemToolRunner } from '../src/windows-acl.ts'

const USER = 'S-1-5-21-1-2-3-1001'
const OWNER_ONLY = `D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;${USER})`

const renames = vi.hoisted(() => ({ failures: [] as string[] }))
const staging = vi.hoisted(() => ({ held: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const code = renames.failures.shift()
      if (code !== undefined) throw Object.assign(new Error(code), { code })
      return actual.rename(from, to)
    },
    rm: async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (staging.held && basename(path).startsWith('.credentials.yaml.')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return actual.rm(path, options)
    },
  }
})

let directory: string
let filename: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-cred-acl-'))
  filename = join(directory, '.credentials.yaml')
})
afterEach(async () => {
  renames.failures = []
  staging.held = false
  await rm(directory, { recursive: true, force: true })
})

/** Stand in for the system tools: report one user and save one descriptor, recording every `icacls` call. */
function tools(sddl = OWNER_ONLY, whoami = `"host\\someone","${USER}"\r\n`): { run: SystemToolRunner; calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    run: async (tool, args) => {
      if (tool === 'whoami') return whoami
      calls.push([...args])
      if (args[1] === '/save') await writeFile(args[2]!, `.credentials.yaml\r\n${sddl}\r\n`, 'utf16le')
      return ''
    },
  }
}

describe('broadPrincipals', () => {
  it.each([
    ['owner, SYSTEM and Administrators', OWNER_ONLY, []],
    ['another single account', `D:(A;;FR;;;${USER})(A;;FR;;;S-1-5-21-1-2-3-1002)`, []],
    ['an empty list, which grants nothing', 'D:P', []],
    ['a deny entry', 'D:(D;;FA;;;WD)(A;;FA;;;SY)', []],
    ['Everyone', 'D:(A;;FR;;;WD)', ['Everyone']],
    ['Everyone by SID', 'D:(A;;FR;;;S-1-1-0)', ['Everyone']],
    ['inherited groups', 'D:AI(A;ID;FA;;;SY)(A;ID;0x1301bf;;;AU)(A;ID;0x1200a9;;;BU)', ['Authenticated Users', 'BUILTIN\\Users']],
    ['groups by SID', 'D:(A;;FR;;;S-1-5-11)(A;;FR;;;S-1-5-32-545)', ['Authenticated Users', 'BUILTIN\\Users']],
    ['one group granted twice', 'D:(A;;FR;;;BU)(A;;FW;;;S-1-5-32-545)', ['BUILTIN\\Users']],
    ['a conditional grant', 'D:(XA;;FR;;;WD;(@User.Title == "x"))', ['Everyone']],
    ['a file without an access list', 'D:NO_ACCESS_CONTROL', ['Everyone']],
    ['unrecognized text', '', ['Everyone']],
  ])('reads %s', (_case, sddl, expected) => {
    expect(broadPrincipals(sddl)).toEqual(expected)
  })
})

describe('assertPrivateWin32', () => {
  it('accepts a private document and leaves no saved descriptor behind', async () => {
    const { run, calls } = tools()
    await expect(assertPrivateWin32(filename, run)).resolves.toBeUndefined()
    expect(calls).toEqual([[filename, '/save', expect.any(String)]])
    expect(existsSync(dirname(calls[0]![2]!))).toBe(false)
  })

  it('names the groups and the command that removes them', async () => {
    const { run } = tools('D:(A;;FR;;;WD)(A;;FR;;;BU)')
    const failure = await assertPrivateWin32(filename, run).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'CREDENTIALS_NOT_PRIVATE' })
    expect((failure as Error).message).toBe(
      `credentials-local: ${filename} is accessible beyond its owner (Everyone, BUILTIN\\Users);`
      + ` run icacls "${filename}" /inheritance:r /grant:r "*${USER}:F" "*S-1-5-18:F" "*S-1-5-32-544:F"`
      + ' /remove:g "*S-1-1-0" "*S-1-5-11" "*S-1-5-32-545" before starting again',
    )
  })

  it('fails instead of accepting a document whose permissions cannot be read', async () => {
    await expect(assertPrivateWin32(filename, () => Promise.reject(new Error('icacls failed')))).rejects.toThrow('icacls failed')
  })
})

describe('writePrivateWin32', () => {
  it('creates the content only inside an already restricted directory and publishes it with its own access list', async () => {
    const { run, calls } = tools()
    const contentAtCall: string[][] = []
    await writePrivateWin32(filename, 'secret', async (tool, args) => {
      if (tool === 'icacls' && args[1] === '/inheritance:r') contentAtCall.push(await readdir(args[0]!))
      return run(tool, args)
    })
    const stage = calls[0]![0]!
    expect(dirname(stage)).toBe(directory)
    expect(contentAtCall).toEqual([[]])
    expect(calls).toEqual([
      [stage, '/inheritance:r', '/grant:r', `*${USER}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
      [join(stage, '.credentials.yaml'), '/inheritance:d'],
    ])
    expect(await readFile(filename, 'utf8')).toBe('secret')
    expect(await readdir(directory)).toEqual(['.credentials.yaml'])
  })

  it.each([
    ['the directory cannot be restricted', '/inheritance:r'],
    ['the file cannot be detached from it', '/inheritance:d'],
  ])('keeps the previous document and removes the staged one when %s', async (_case, failing) => {
    await writeFile(filename, 'previous')
    const { run } = tools()
    await expect(writePrivateWin32(filename, 'secret', (tool, args) => (
      args[1] === failing ? Promise.reject(new Error('refused')) : run(tool, args)
    ))).rejects.toThrow('refused')
    expect(await readFile(filename, 'utf8')).toBe('previous')
    expect(await readdir(directory)).toEqual(['.credentials.yaml'])
  })

  it('refuses to write when the user cannot be identified', async () => {
    const { run } = tools(OWNER_ONLY, 'unexpected')
    await expect(writePrivateWin32(filename, 'secret', run)).rejects.toMatchObject({ code: 'CREDENTIALS_PERMISSIONS_UNKNOWN' })
    expect(await readdir(directory)).toEqual([])
  })

  it('retries a replacement other software blocks for a moment', async () => {
    renames.failures = ['EPERM', 'EBUSY']
    await writePrivateWin32(filename, 'secret', tools().run)
    expect(await readFile(filename, 'utf8')).toBe('secret')
  })

  it('reports a finished replacement as saved when other software holds the staging directory', async () => {
    staging.held = true
    await writePrivateWin32(filename, 'secret', tools().run)
    expect(await readFile(filename, 'utf8')).toBe('secret')
  })

  it('reports a replacement that stays blocked or fails for another reason', async () => {
    renames.failures = Array.from({ length: 9 }, () => 'EPERM')
    await expect(writePrivateWin32(filename, 'secret', tools().run)).rejects.toMatchObject({ code: 'EPERM' })
    renames.failures = ['EXDEV']
    await expect(writePrivateWin32(filename, 'secret', tools().run)).rejects.toMatchObject({ code: 'EXDEV' })
    expect(await readdir(directory)).toEqual([])
  })
})

describe.runIf(process.platform === 'win32')('on Windows', () => {
  const KEY = credentialRef('DSH_CRED_ACL')
  const run = promisify(execFile)
  const icacls = (...args: string[]) => run('icacls.exe', args, { windowsHide: true })

  /** The document's access list as SDDL. */
  async function dacl(path: string): Promise<string> {
    const saved = join(directory, 'saved-dacl')
    await icacls(path, '/save', saved)
    const text = await readFile(saved, 'utf16le')
    await rm(saved)
    return text.split('\r\n')[1]!
  }

  async function boot(): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(LocalCredentialProvider, { path: filename, watch: false })
    return ctx
  }

  /** Make the harness home as open as a folder on a data drive: every new file starts readable by all users. */
  beforeEach(() => icacls(directory, '/grant', '*S-1-1-0:(OI)(CI)R', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-5-11:(OI)(CI)M'))

  it('writes a private document into a directory open to every user', async () => {
    const ctx = await boot()
    await ctx.credentials.set(KEY, 'one')
    expect(await dacl(filename)).toMatch(/^D:PAI?(?:\(A;;FA;;;(?:BA|SY|S-1-5-21-[\d-]+)\)){3}$/)
    // Every write path replaces the file, so each must keep it private.
    await ctx.credentials.modifyRecord(credentialKey('owner', 'id'), () => Promise.resolve({ kind: 'api-key', key: 'k' }))
    await ctx.credentials.deleteRecord(credentialKey('owner', 'id'))
    expect(broadPrincipals(await dacl(filename))).toEqual([])
    await icacls(directory, '/grant', '*S-1-1-0:(OI)(CI)F')
    expect(broadPrincipals(await dacl(filename))).toEqual([])
    expect(await (await boot()).credentials.resolve(KEY)).toEqual({ value: 'one', source: 'file' })
    expect(await readdir(directory)).toEqual(['.credentials.yaml'])
  })

  it('refuses a document that inherited access for every user, and accepts it after the printed command', async () => {
    await writeFile(filename, 'version: 1\nrefs:\n  DSH_CRED_ACL: leaked\n')
    const failure = await boot().catch((error: unknown) => error) as Error
    expect(failure).toMatchObject({ code: 'CREDENTIALS_NOT_PRIVATE' })
    expect(failure.message).toContain('Everyone')
    expect(failure.message).not.toContain('leaked')
    const command = /icacls (.*) before starting again/.exec(failure.message)![1]!
    await icacls(...[...command.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]!))
    expect(await (await boot()).credentials.resolve(KEY)).toEqual({ value: 'leaked', source: 'file' })
  })

  it.each(['*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545'])('refuses a private document after %s is granted read access', async (sid) => {
    await writePrivateWin32(filename, 'version: 1\n')
    await assertPrivateWin32(filename)
    await icacls(filename, '/grant', `${sid}:R`)
    await expect(assertPrivateWin32(filename)).rejects.toMatchObject({ code: 'CREDENTIALS_NOT_PRIVATE' })
  })

  it('stops a write when an existing document became readable by other users', async () => {
    const ctx = await boot()
    await ctx.credentials.set(KEY, 'one')
    await icacls(filename, '/grant', '*S-1-5-32-545:R')
    await expect(ctx.credentials.set(KEY, 'two')).rejects.toMatchObject({ code: 'CREDENTIALS_NOT_PRIVATE' })
    expect(await readFile(filename, 'utf8')).toContain('one')
  })

  it('makes files created later in a restricted directory private', async () => {
    const stage = await mkdtemp(join(directory, 'stage-'))
    await restrictDirectoryWin32(stage)
    await writeFile(join(stage, 'file'), 'x')
    expect(broadPrincipals(await dacl(join(stage, 'file')))).toEqual([])
    await chmod(join(stage, 'file'), 0o600)
  })
})
