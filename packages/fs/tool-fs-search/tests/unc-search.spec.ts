/** Local-only Windows share and device-path refusals before spawning ripgrep. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SubprocessRuntime, type SubprocessHandle, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { assertSearchPathAllowed, runRipgrep, SearchError } from '../src/search-core.ts'

class RejectSpawnSubprocess extends SubprocessRuntime {
  readonly spawned = vi.fn()
  async terminalEnvironment() { return { platform: 'windows' as const } }
  async resolveExecutable(command: string): Promise<string> { return command }
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawned(spec)
    throw new Error('spawn must not be called for blocked Windows shares or device paths')
  }
  async spawnTerminal(): Promise<never> { throw new Error('unused') }
}

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('assertSearchPathAllowed', () => {
  it.each([
    String.raw`\\remote-host.invalid\C$\Windows\win.ini`,
    '//remote-host.invalid/C$/Windows/win.ini',
    String.raw`\??\UNC\remote-host.invalid\C$\Windows\win.ini`,
    '/??/UNC/remote-host.invalid/C$/Windows/win.ini',
    String.raw`\??\GLOBALROOT\Device\Mup\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\?\UNC\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\.\UNC\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\?\GLOBALROOT\Device\Mup\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\?\Global\UNC\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\.\C:\..\UNC\remote-host.invalid\C$\Windows\win.ini`,
    String.raw`\\localhost%.attacker.test\share\file.txt`,
    String.raw`\\evil.localhost\share\file.txt`,
    String.raw`\\?\UNC\localhost/.attacker.invalid\share\file.txt`,
  ])('rejects disallowed Windows path %s before search launch', (blockedPath) => {
    expect(() => { assertSearchPathAllowed('grep', blockedPath, 'C:\\workspace', 'win32') }).toThrow(SearchError)
    expect(() => { assertSearchPathAllowed('glob', undefined, blockedPath, 'win32') }).toThrow(SearchError)
  })

  it('allows local Windows paths, WSL paths, allowlisted UNC hosts, and explicit opt-out', () => {
    expect(() => { assertSearchPathAllowed('grep', 'C:\\workspace\\src', 'C:\\workspace', 'win32') }).not.toThrow()
    expect(() => { assertSearchPathAllowed('grep', String.raw`\\?\C:\workspace\src`, 'C:\\workspace', 'win32') }).not.toThrow()
    expect(() => { assertSearchPathAllowed('grep', String.raw`\\wsl.localhost\Ubuntu\home\src`, 'C:\\workspace', 'win32') }).not.toThrow()

    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'allowed-share.invalid')
    expect(() => { assertSearchPathAllowed('grep', String.raw`\\allowed-share.invalid\share\src`, 'C:\\workspace', 'win32') }).not.toThrow()

    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', '')
    vi.stubEnv('DSH_LOCAL_ONLY', '0')
    expect(() => { assertSearchPathAllowed('grep', String.raw`\\remote-host.invalid\share\src`, 'C:\\workspace', 'win32') }).not.toThrow()
  })

  it.skipIf(process.platform !== 'win32')('refuses blocked share in runRipgrep without spawning ripgrep', async () => {
    const ctx = new Context()
    const subprocess = new RejectSpawnSubprocess(ctx)
    const exec: ToolExecution = {
      signal: new AbortController().signal,
    } as ToolExecution
    await expect(runRipgrep(
      ctx, exec, 'grep', ['--json', 'foo', String.raw`\\remote-host.invalid\C$\Windows\win.ini`],
      1024, 1000, 1024, String.raw`\\remote-host.invalid\C$\Windows\win.ini`,
    )).rejects.toMatchObject({ name: 'SearchError', code: 'SEARCH_FAILED' })
    expect(subprocess.spawned).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})
