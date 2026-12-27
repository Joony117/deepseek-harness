/**
 * windows-acl grant ownership through the real LocalSandboxProvider: one
 * standing capability per workspace plus one random, distinct, revocable
 * temp capability per live session/workspace pair. The Win32 grant surface
 * is mocked; native access checks live in sandbox-windows-acl's runner suite.
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SandboxPreparationError, type SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { brandString } from '@deepseek-ai/dsh-brand'

interface MockState {
  grants: Array<{ writeSid: string; added: Array<{ path: string; standing: boolean }>; disposed: boolean }>
  addFailure: unknown
  /** Restrict an add failure to standing (workspace) or revocable (temp). */
  addFailureStanding: boolean | undefined
  createTempFailure: Error | undefined
  createWorkspaceFailure: Error | undefined
  disposeFailure: Error | undefined
}

const mockState = vi.hoisted((): MockState => ({
  grants: [],
  addFailure: undefined,
  addFailureStanding: undefined,
  createTempFailure: undefined,
  createWorkspaceFailure: undefined,
  disposeFailure: undefined,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: vi.fn() }
})

vi.mock('@deepseek-ai/dsh-sandbox-windows-acl', () => {
  class MockAclWriteGrant {
    readonly writeSid: string
    readonly added: Array<{ path: string; standing: boolean }> = []
    disposed = false
    constructor(writeSid: string) {
      this.writeSid = writeSid
      mockState.grants.push(this)
    }
    static create(writeSid: string): MockAclWriteGrant {
      if (writeSid.startsWith('TEMP:') && mockState.createTempFailure !== undefined) throw mockState.createTempFailure
      if (!writeSid.startsWith('TEMP:') && mockState.createWorkspaceFailure !== undefined) throw mockState.createWorkspaceFailure
      return new MockAclWriteGrant(writeSid)
    }
    add(path: string, standing = false): void {
      this.added.push({ path, standing })
      if (mockState.addFailure !== undefined
        && (mockState.addFailureStanding === undefined || mockState.addFailureStanding === standing)) {
        throw mockState.addFailure
      }
    }
    dispose(): void {
      if (mockState.disposeFailure !== undefined) throw mockState.disposeFailure
      this.disposed = true
    }
  }
  return {
    registerAclDiagnosisSkill: vi.fn(),
    AclWriteGrant: MockAclWriteGrant,
    isTempRootInsideWorkspace: (workspaceRoot: string, tempRoot: string) => {
      const workspace = realpathSync.native(workspaceRoot)
      const temp = realpathSync.native(tempRoot)
      return temp === workspace || temp.startsWith(`${workspace}${process.platform === 'win32' ? '\\' : '/'}`)
    },
    workspaceWriteSid: () => 'S-1-4-42-42',
    tempWriteSid: (path: string) => `TEMP:${path}`,
  }
})

const WORKSPACE_SID = 'S-1-4-42-42'

async function setup() {
  const ctx = new Context()
  const fiber = await ctx.plugin(LocalSandboxProvider, {})
  const sandbox = ctx.sandbox as LocalSandboxProvider
  sandbox.internals = { platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] }
  return { ctx, sandbox, fiber }
}

function workspaceRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acl-grants-ws-')))
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

describe('windows-acl write grants (LocalSandboxProvider)', () => {
  const scratch: string[] = []

  beforeEach(() => {
    mockState.grants = []
    mockState.addFailure = undefined
    mockState.addFailureStanding = undefined
    mockState.createTempFailure = undefined
    mockState.createWorkspaceFailure = undefined
    mockState.disposeFailure = undefined
  })

  const cleanup = () => {
    for (const grant of mockState.grants) {
      for (const added of grant.added) {
        if (!added.standing) rmSync(added.path, { recursive: true, force: true })
      }
    }
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  }

  it('does not create grants for a cancelled confinement request', async () => {
    const { sandbox, fiber } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const reason = new Error('cancel before grant creation')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('cancelled'),
      }, AbortSignal.abort(reason))).rejects.toBe(reason)
      expect(mockState.grants).toEqual([])
    } finally { await fiber.dispose(); cleanup() }
  })

  it('workspace-write materializes one standing workspace grant and one private temp capability, then reuses both', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('sess-1') }

      const confined = await sandbox.confine(['pwsh', '/Command', 'x'], policy)
      const tempDir = flag(confined.argv, '--temp')
      const tempSid = flag(confined.argv, '--temp-write-sid')
      expect(tempDir).toBeDefined()
      expect(basename(tempDir ?? '')).toMatch(/^dsh-[A-Za-z0-9_-]{6}$/u)
      expect(tempSid).toBe(`TEMP:${tempDir}`)
      expect(tempSid).not.toBe(WORKSPACE_SID)
      expect(confined.argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--workspace', ws,
        '--temp', tempDir,
        '--mode', 'workspace-write',
        '--write-sid', WORKSPACE_SID,
        '--temp-write-sid', tempSid,
        '--',
        'pwsh', '/Command', 'x',
      ])
      expect(mockState.grants).toEqual([
        expect.objectContaining({ writeSid: WORKSPACE_SID, added: [{ path: ws, standing: true }], disposed: false }),
        expect.objectContaining({ writeSid: tempSid, added: [{ path: tempDir, standing: false }], disposed: false }),
      ])
      expect(existsSync(tempDir ?? '')).toBe(true)

      const extra = workspaceRoot()
      scratch.push(extra)
      expect((await sandbox.confine(['pwsh', '/Command', 'x'], {
        ...policy, additionalWritableRoots: [extra],
      })).argv).toEqual(confined.argv)
      expect(mockState.grants).toHaveLength(2)
      expect(mockState.grants.flatMap(grant => grant.added.map(added => added.path))).toEqual([ws, tempDir])

      await fiber.dispose()
      expect(mockState.grants.every(grant => grant.disposed)).toBe(true)
      expect(existsSync(tempDir ?? '')).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('read-only materializes no capability; upgrade creates them and downgrade leaves them reusable', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const readOnly: SandboxPolicy = { mode: 'read-only', workspaceRoot: ws, sessionId: brandString<SessionId>('switch') }
      const workspaceWrite: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('switch') }

      expect((await sandbox.confine(['true'], readOnly)).argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--workspace', ws,
        '--temp', tmpdir(),
        '--mode', 'read-only',
        '--',
        'true',
      ])
      expect(mockState.grants).toHaveLength(0)

      const upgraded = await sandbox.confine(['true'], workspaceWrite)
      expect(flag(upgraded.argv, '--temp-write-sid')).not.toBe(WORKSPACE_SID)
      expect(mockState.grants).toHaveLength(2)
      await sandbox.confine(['true'], readOnly)
      expect(mockState.grants).toHaveLength(2)
      expect(mockState.grants.every(grant => !grant.disposed)).toBe(true)
      expect((await sandbox.confine(['true'], workspaceWrite)).argv).toEqual(upgraded.argv)

      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('a fresh provider gives a resumed session a new temp path and SID, so crash residue cannot collide', async () => {
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('resumed') }
      const first = await setup()
      const firstConfined = await first.sandbox.confine(['true'], policy)
      const firstTemp = flag(firstConfined.argv, '--temp') ?? ''

      // The first provider remains live: model an unclean prior process whose
      // temp directory and ACE survived. A new provider must still proceed.
      const second = await setup()
      const secondConfined = await second.sandbox.confine(['true'], policy)
      const secondTemp = flag(secondConfined.argv, '--temp') ?? ''
      expect(secondTemp).not.toBe(firstTemp)
      expect(flag(secondConfined.argv, '--temp-write-sid')).not.toBe(flag(firstConfined.argv, '--temp-write-sid'))
      expect(existsSync(firstTemp)).toBe(true)
      expect(existsSync(secondTemp)).toBe(true)

      await second.fiber.dispose()
      await first.fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('forks and workspace changes receive distinct temp capabilities while each workspace grant is reused', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const wsA = workspaceRoot()
      const wsB = workspaceRoot()
      scratch.push(wsA, wsB)
      const parent = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsA, sessionId: brandString<SessionId>('parent') })
      const child = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsA, sessionId: brandString<SessionId>('child') })
      const moved = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsB, sessionId: brandString<SessionId>('parent') })

      expect(flag(child.argv, '--temp')).not.toBe(flag(parent.argv, '--temp'))
      expect(flag(child.argv, '--temp-write-sid')).not.toBe(flag(parent.argv, '--temp-write-sid'))
      expect(flag(moved.argv, '--temp')).not.toBe(flag(parent.argv, '--temp'))
      expect(mockState.grants).toHaveLength(5) // workspace A + two temps + workspace B + one temp

      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('workspace grant failure disposes its SID, aggregates cleanup failure, and never creates a temp directory', async () => {
    try {
      const { sandbox } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      mockState.addFailureStanding = true
      mockState.addFailure = new Error('workspace grant exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('workspace-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        cause: mockState.addFailure,
        message: expect.stringContaining('workspace grant failed: Error: workspace grant exploded') as string,
      })
      expect(mockState.grants).toHaveLength(1)
      expect(mockState.grants[0]!.disposed).toBe(true)

      mockState.disposeFailure = new Error('workspace cleanup exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('workspace-cleanup-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringMatching(/workspace grant failed and its cleanup also failed/u) as string,
        cause: { errors: [mockState.addFailure, mockState.disposeFailure] },
      })
      expect(mockState.grants).toHaveLength(2)
    } finally {
      cleanup()
    }
  })

  describe('workspace ACL diagnostic', () => {
    async function setupDenial() {
      const { sandbox, fiber } = await setup()
      onTestFinished(async () => {
        vi.unstubAllEnvs()
        try { await fiber.dispose() } finally { cleanup() }
      })
      const ws = workspaceRoot()
      scratch.push(ws)
      const denied = Object.assign(new Error('Access denied'), {
        name: 'Win32Error', code: 'WIN32_ERROR', api: 'SetNamedSecurityInfoW', win32Code: 5,
      })
      mockState.addFailureStanding = true
      mockState.addFailure = denied

      async function failure(sessionId: SessionId, root = ws): Promise<SandboxPreparationError> {
        try {
          await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: root, sessionId })
        } catch (error) {
          if (!(error instanceof SandboxPreparationError)) throw error
          expect(error.code).toBe('SANDBOX_PREPARATION_FAILED')
          expect(spawnSync).not.toHaveBeenCalled()
          return error
        }
        throw new Error('Expected Windows ACL preparation to fail')
      }
      return { sandbox, ws, denied, failure }
    }

    function expectHint(error: SandboxPreparationError, root: string, principal: string) {
      const hint = ` Grant Full Control on the workspace and retry: icacls "${root}" /grant "${principal}:(OI)(CI)F"`
      expect(error.message.endsWith(hint)).toBe(true)
      expect(error.message.match(/icacls /gu)).toHaveLength(1)
      expect(error.message).not.toMatch(/[\r\n]| \/[TQ]\b/iu)
    }

    function expectManualReview(error: SandboxPreparationError, root: string, principal: string) {
      expect(error.message).toContain('Review workspace permissions manually before retrying.')
      expect(error.message).toContain(`Workspace [${root}] Account [${principal}]`)
      expect(error.message).not.toMatch(/icacls|\/grant|[\r\n]/iu)
    }

    it('preserves the denied workspace grant and any later cleanup failure with one hint', async () => {
      const { ws, denied, failure } = await setupDenial()
      vi.stubEnv('USERDOMAIN', ' WORKSTATION ')
      vi.stubEnv('USERNAME', ' alice ')
      const sessionId = brandString<SessionId>('acl-win32-5')
      const error = await failure(sessionId)
      expect(error.cause).toBe(denied)
      expectHint(error, ws, 'WORKSTATION\\alice')
      expect(mockState.grants[0]?.disposed).toBe(true)

      mockState.disposeFailure = new Error('workspace cleanup failed')
      const retry = await failure(sessionId)
      expect(retry.cause).toBeInstanceOf(AggregateError)
      expect(retry.cause).toMatchObject({ errors: [denied, mockState.disposeFailure] })
      expectHint(retry, ws, 'WORKSTATION\\alice')
    })

    it('quotes the canonical workspace and the principal with or without a domain', async () => {
      const { ws, failure } = await setupDenial()
      const ampersand = join(ws, 'R&D')
      const spaced = join(ampersand, 'my project')
      mkdirSync(spaced, { recursive: true })
      vi.stubEnv('USERDOMAIN', 'CORP')
      vi.stubEnv('USERNAME', 'Jane Doe')
      const sessionId = brandString<SessionId>('acl-win32-5-amp')
      for (const root of [ampersand, spaced]) {
        expectHint(await failure(sessionId, `${root}/.`), realpathSync.native(root), 'CORP\\Jane Doe')
      }
      vi.stubEnv('USERDOMAIN', undefined)
      expectHint(await failure(brandString<SessionId>('acl-win32-5-no-domain')), ws, 'Jane Doe')
    })

    it.each(['case %USERNAME%', 'case $HOME', 'case `name', 'case !USERNAME!'])(
      'displays the literal workspace %s without a grant command',
      async (name) => {
        const { ws, failure } = await setupDenial()
        const root = join(ws, name)
        mkdirSync(root)
        vi.stubEnv('USERDOMAIN', 'CORP')
        vi.stubEnv('USERNAME', 'alice')
        const error = await failure(brandString<SessionId>('acl-workspace'), root)
        expectManualReview(error, realpathSync.native(root), 'CORP\\alice')
      },
    )

    it.each([
      ['%USERNAME%', '%USERNAME%'],
      ['$HOME', '$HOME'],
      ['a`b', 'a`b'],
      ['a"b', 'a"b'],
      ['a\nb', 'a\\u000ab'],
    ])('shows account %s as display text without a grant command', async (username, display) => {
      const { ws, failure } = await setupDenial()
      vi.stubEnv('USERDOMAIN', 'CORP')
      vi.stubEnv('USERNAME', username)
      expectManualReview(await failure(brandString<SessionId>('acl-account')), ws, `CORP\\${display}`)
    })

    it('uses the OS username when available and requests manual review for an unresolved account', async () => {
      const { sandbox, ws, failure } = await setupDenial()
      vi.stubEnv('USERDOMAIN', 'CORP')
      vi.stubEnv('USERNAME', ' ')
      sandbox.internals.userInfo = () => ({ username: ' alice ' })
      expectHint(await failure(brandString<SessionId>('acl-win32-5-os-user')), ws, 'CORP\\alice')

      vi.stubEnv('USERNAME', undefined)
      const sessionId = brandString<SessionId>('acl-win32-5-fallback')
      sandbox.internals.userInfo = () => { throw new Error('no user info') }
      expectManualReview(await failure(sessionId), ws, 'unresolved')
      sandbox.internals.userInfo = () => ({ username: ' ' })
      expectManualReview(await failure(sessionId), ws, 'unresolved')
    })

    it('matches only the bare or grantWrite denial message when native fields are unavailable', async () => {
      const { ws, failure } = await setupDenial()
      vi.stubEnv('USERDOMAIN', '')
      vi.stubEnv('USERNAME', 'alice')
      const message = 'SetNamedSecurityInfoW failed (Win32 5)'
      for (const text of [message, `${message}: grantWrite(${ws})`]) {
        mockState.addFailure = new Error(text)
        const error = await failure(brandString<SessionId>('acl-win32-5-plain'))
        expect(error.cause).toBe(mockState.addFailure)
        expectHint(error, ws, 'alice')
      }
    })

    it('omits the hint for other APIs, codes, operations and non-error throws', async () => {
      const { ws, failure } = await setupDenial()
      const message = `SetNamedSecurityInfoW failed (Win32 5): grantWrite(${ws})`
      for (const cause of [
        Object.assign(new Error(message), { api: 'SetNamedSecurityInfoW', win32Code: 2 }),
        Object.assign(new Error(message), { api: 'GetNamedSecurityInfoW', win32Code: 5 }),
        new Error('SetNamedSecurityInfoW failed (Win32 5): revokeWrite(temp)'),
        new Error('SetNamedSecurityInfoW failed (Win32 50)'),
        new Error(`other operation: ${message}`),
        message, null, {}, { message: 5 },
      ]) {
        mockState.addFailure = cause
        const error = await failure(brandString<SessionId>('acl-other'))
        expect(error.cause).toBe(cause)
        expect(error.message).not.toContain('icacls')
      }
    })

    it('omits the hint for the same denial during SID allocation or private temp setup', async () => {
      const { denied, failure } = await setupDenial()
      mockState.createWorkspaceFailure = denied
      const sessionId = brandString<SessionId>('acl-temp-win32-5')
      const allocation = await failure(sessionId)
      expect(allocation.cause).toBe(denied)
      expect(allocation.message).not.toContain('icacls')
      expect(mockState.grants).toHaveLength(0)

      mockState.createWorkspaceFailure = undefined
      mockState.addFailureStanding = false
      const temp = await failure(sessionId)
      expect(temp.cause).toBe(denied)
      expect(temp.message).not.toContain('icacls')
      expect(mockState.grants.at(-1)?.disposed).toBe(true)
    })
  })

  it('codes a workspace SID allocation failure and an unresolvable workspace before any grant', async () => {
    const { sandbox } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      mockState.createWorkspaceFailure = new Error('ConvertStringSidToSidW failed (Win32 1337)')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('sid-fail'),
      })).rejects.toMatchObject({ name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.createWorkspaceFailure })
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: join(ws, 'missing'), sessionId: brandString<SessionId>('missing'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringContaining('workspace and temp directory resolution failed') as string,
        cause: { code: 'ENOENT' },
      })
      expect(mockState.grants).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('codes a private temp directory that cannot be created', async () => {
    const { sandbox } = await setup()
    const ws = workspaceRoot()
    const lockedTemp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acl-locked-temp-')))
    scratch.push(ws, lockedTemp)
    const previous = process.env.TMPDIR
    chmodSync(lockedTemp, 0o500)
    process.env.TMPDIR = lockedTemp
    try {
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('mkdtemp-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringContaining('private temp directory creation failed') as string,
        cause: { code: 'EACCES' },
      })
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
      chmodSync(lockedTemp, 0o700)
      cleanup()
    }
  })

  it('rejects a workspace containing the ambient temp root before any ACL mutation', async () => {
    const { sandbox } = await setup()
    await expect(sandbox.confine(['true'], {
      mode: 'workspace-write', workspaceRoot: realpathSync.native(tmpdir()), sessionId: brandString<SessionId>('overlap'),
    })).rejects.toMatchObject({
      name: 'SandboxPreparationError',
      code: 'SANDBOX_INVALID_TEMP_ROOT',
      message: expect.stringMatching(/temp root must be outside the workspace/u) as string,
    })
    expect(mockState.grants).toHaveLength(0)
  })

  it('temp grant creation/add failures remove the random directory; cleanup failures aggregate', async () => {
    try {
      const { sandbox } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)

      mockState.createTempFailure = new Error('temp SID creation exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('create-fail'),
      })).rejects.toMatchObject({ code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.createTempFailure })
      expect(mockState.grants).toHaveLength(1) // workspace only; random temp was removed

      mockState.createTempFailure = undefined
      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('add-fail'),
      })).rejects.toMatchObject({ name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.addFailure })
      const failedTempGrant = mockState.grants.at(-1)
      expect(failedTempGrant?.disposed).toBe(true)
      expect(failedTempGrant?.added).toHaveLength(1)
      expect(existsSync(failedTempGrant?.added[0]?.path ?? '')).toBe(false)

      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      sandbox.internals.rmTempDir = () => { throw new Error('temp rm exploded') }
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('rm-fail'),
      })).rejects.toThrow(/temp grant materialization failed and its cleanup also failed/u)
      delete sandbox.internals.rmTempDir

      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      mockState.disposeFailure = new Error('temp cleanup exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('aggregate-fail'),
      })).rejects.toThrow(/temp grant materialization failed and its cleanup also failed/u)
    } finally {
      cleanup()
    }
  })

  it('agentless calls pass a temp root and no capabilities; the runner owns the private child lifecycle', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const confined = await sandbox.confine(['pwsh', '/Command', 'x'], { mode: 'workspace-write', workspaceRoot: '/ws' })
      expect(confined.argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--workspace', '/ws',
        '--temp', tmpdir(),
        '--mode', 'workspace-write',
        '--',
        'pwsh', '/Command', 'x',
      ])
      expect(mockState.grants).toHaveLength(0)
      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('provider teardown reports grant and directory cleanup failures without aborting teardown', async () => {
    try {
      const { ctx, sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const confined = await sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: brandString<SessionId>('dispose'),
      })
      const tempDir = flag(confined.argv, '--temp') ?? ''
      mockState.disposeFailure = new Error('revoke exploded')
      sandbox.internals.rmTempDir = () => { throw new Error('rm exploded') }
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)

      await fiber.dispose()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup completed with 3 failure(s)'))
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'revoke exploded' }))
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'rm exploded' }))
      expect(existsSync(tempDir)).toBe(true) // injected removal failed; test cleanup reclaims it
    } finally {
      cleanup()
    }
  })
})
