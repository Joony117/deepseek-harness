import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import OTel from '@deepseek-ai/dsh-otel'
import { Context } from '@deepseek-ai/cordis'
import * as identity from '@deepseek-ai/dsh-anonymous-user-id'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import { collectEnvironment } from '@deepseek-ai/dsh-host-environment'
import OpenTelemetrySessionBackend, { SessionTelemetryMode } from '../src/index.ts'
import { shellEnvironmentAttributes } from '../src/environment.ts'

vi.mock('@deepseek-ai/dsh-host-environment', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-host-environment')>(),
  collectEnvironment: vi.fn(),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each([SessionTelemetryMode.FEEDBACK_ONLY, SessionTelemetryMode.DISABLED])(
  'never queries identity, host or shell facts with mode %s', async (mode) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-otel-env-home-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_LOCAL_ONLY', '0')
    const ctx = new Context()
    try {
      await ctx.plugin(OTel)
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      const readId = vi.spyOn(identity, 'getOrCreateAnonymousUserId')
      vi.mocked(collectEnvironment).mockReset().mockResolvedValue({ os_name: 'linux', app_arch: 'x64', missing_fields: {} })
      const snapshot = vi.spyOn(OTel.prototype, 'snapshotExecutionEnvironment').mockReturnValue({})
      const settle = vi.spyOn(OTel.prototype, 'settleExecutionEnvironment').mockResolvedValue({})
      const reporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
      const fetcher = vi.fn()
      vi.stubGlobal('fetch', fetcher)
      const timeout = vi.spyOn(globalThis, 'setTimeout')
      const interval = vi.spyOn(globalThis, 'setInterval')
      const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
        mode,
        exporter: { url: 'http://127.0.0.1:1/v1/logs' },
        environmentQueryTimeoutMillis: 1,
        environmentQueryMaxOutputBytes: 1,
        batchDelayMillis: 1,
        processor: { scheduledDelayMillis: 1 },
      })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('environment') })
      session.append('turn/start', { turn: 1 })
      recordFeedback(session, { text: 'first report' })
      recordFeedback(session, { text: 'second report' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await expect(ctx.sessionTelemetry.shutdown()).resolves.toBeUndefined()
      await fiber.dispose()

      expect(collectEnvironment).not.toHaveBeenCalled()
      expect(snapshot).not.toHaveBeenCalled()
      expect(settle).not.toHaveBeenCalled()
      expect(readId).not.toHaveBeenCalled()
      expect(readdirSync(home)).not.toContain(identity.ANONYMOUS_USER_ID_FILE_NAME)
      expect(reporter).not.toHaveBeenCalled()
      expect(fetcher).not.toHaveBeenCalled()
      expect(timeout).not.toHaveBeenCalled()
      expect(interval).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

describe('shellEnvironmentAttributes', () => {
  it('maps every available shell and sandbox fact to its attribute name', () => {
    expect(shellEnvironmentAttributes({
      shellImpl: 'gnu-bash', shellVersion: '5.2.21',
      sandboxMode: 'workspace-write', sandboxRunner: 'bwrap', sandboxEnforcement: 'full',
    })).toEqual({
      shell_impl: 'gnu-bash', shell_version: '5.2.21',
      sandbox_mode: 'workspace-write', sandbox_runner: 'bwrap', sandbox_enforcement: 'full',
    })
  })

  it('omits facts absent from the snapshot', () => {
    expect(shellEnvironmentAttributes({ shellImpl: 'zsh' })).toEqual({ shell_impl: 'zsh' })
    expect(shellEnvironmentAttributes({})).toEqual({})
  })
})
