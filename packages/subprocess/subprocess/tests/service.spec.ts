import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { scrubbedParentEnv, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'

/**
 * Minimal concrete service: a hand-built handle. The seam is spawn-only —
 * defaulting, shell semantics, and deadlines belong to callers — so this stub
 * is all an implementation owes the abstract class.
 */
class StubSubprocessRuntime extends SubprocessRuntime {
  async terminalEnvironment() { return { platform: 'posix' as const } }
  async resolveExecutable(command: string): Promise<string> {
    return `/bin/${command}`
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const read: SubprocessOutputRead = { text: '', nextOffset: 0, lossy: false }
    const collected = spec.stdio.stdout !== 'pipe' && spec.stdio.stdout !== 'inherit'
      ? { stdout: { readFrom: () => read } }
      : {}
    return {
      control: undefined,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected,
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => {},
      waitForExit: () => Promise.resolve(true),
    }
  }

  async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return {
      pid: spec.argv.length,
      output: new PassThrough(),
      done: Promise.resolve({ exitCode: 0, signal: null }),
      write: async () => {},
      resize: async () => {},
      inspectActivity: async () => ({ state: 'unknown' as const, revision: 0 }),
      inspectForeground: async () => ({ processGroupId: 1, inputWaiting: true }),
      signalForeground: async () => 1,
      terminate: async () => {},
    }
  }
}

describe('SubprocessRuntime seam', () => {
  it('a concrete subclass registers as ctx.subprocess and serves the abstract API', async () => {
    const ctx = new Context()
    await ctx.plugin(StubSubprocessRuntime)
    const handle = ctx.subprocess.spawn({
      argv: ['true'],
      cwd: '/stub',
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1 }, stderr: 'inherit' },
      graceMs: 1,
    })
    expect(Object.hasOwn(handle, 'pid')).toBe(false)
    expect(handle.collected.stdout!.readFrom(0)).toEqual({ text: '', nextOffset: 0, lossy: false })
    handle.terminate()
    await expect(handle.waitForExit()).resolves.toBe(true)
    const outcome = await handle.done
    expect(outcome.exitCode).toBe(0)
  })

  it('loading a second implementation throws (one subprocess service per context — cordis standard)', async () => {
    const ctx = new Context()
    await ctx.plugin(StubSubprocessRuntime)
    class SecondService extends StubSubprocessRuntime {}
    await expect(ctx.plugin(SecondService)).rejects.toThrow(/service "subprocess" has been registered/)
  })

  it('keeps development and egress settings in a real child while dropping ambient credentials', () => {
    onTestFinished(() => { vi.unstubAllEnvs() })
    const sensitive = [
      'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
      'BRAVE_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'DSH_AUTH_TOKEN', 'DSH_API_KEY', 'DSH_ACCOUNT_TOKEN',
      'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'mixed_Case_aPi_KeY',
      'AWS_SHARED_CREDENTIALS_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_STORAGE_CONNECTION_STRING',
      'NPM_CONFIG__AUTH', 'DSH_SESSION_ID', 'DSH_LOCAL_ONLY_EXTRA', 'DSH_SUBPROCESS_CONTROL',
      'MYSQL_PWD', 'GITHUB_PAT', 'GH_PAT', 'GITLAB_PAT', 'DB_PASS', 'SMTP_PASS',
      'DATABASE_URL', 'REDIS_URL', 'POSTGRES_URL', 'MONGO_URL', 'MONGODB_URI', 'SENTRY_DSN', 'PGPASSWORD', 'REDIS_PASSWORD',
    ]
    for (const key of sensitive) vi.stubEnv(key, 'fixture-only')
    const ordinary = {
      HOME: 'home', USERPROFILE: 'profile', LANG: 'en_US.UTF-8', TERM: 'xterm', TEMP: 'temp', TMP: 'tmp',
      NODE_ENV: 'test', NODE_NO_WARNINGS: '1', DSH_LOCAL_ONLY: '1', DSH_EGRESS_ALLOW_HOSTS: 'one.test, two.test',
    }
    for (const [key, value] of Object.entries(ordinary)) vi.stubEnv(key, value)
    const env = scrubbedParentEnv()
    const script = `
      const missing = ${JSON.stringify(sensitive)}.every(key => process.env[key] === undefined)
      const retained = Object.entries(${JSON.stringify(ordinary)}).every(([key, value]) => process.env[key] === value)
      process.stdout.write(String(missing && retained && Boolean(process.env.PATH)))
    `
    expect(execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8', windowsHide: true })).toBe('true')
    expect(process.env.DEEPSEEK_API_KEY).toBe('fixture-only')
    expect(env).not.toBe(process.env)
  })

  it.each(['MySql_Pwd', 'GitHub_Pat', 'Database_Url', 'App_Db_Dsn', 'PgPassword', 'Redis_Password'])(
    'drops %s regardless of casing and keeps ordinary database settings', (name) => {
      onTestFinished(() => { vi.unstubAllEnvs() })
      vi.stubEnv(name, 'fixture-only')
      vi.stubEnv('DATABASE_HOST', 'localhost')
      const env = scrubbedParentEnv()
      expect(Object.keys(env).map(key => key.toUpperCase())).not.toContain(name.toUpperCase())
      expect(env.DATABASE_HOST).toBe('localhost')
    },
  )

  it('scrubbedParentEnv drops credential-shaped and DSH_ names (case-insensitively) but keeps PATH', () => {
    process.env.DSH_SCRUB_PROBE = 'stale'
    process.env.dsh_scrub_probe_lower = 'stale'
    process.env.SCRUB_PROBE_TOKEN = 'secret'
    process.env.SCRUB_PROBE_PASSWORD = 'secret'
    process.env.SCRUB_PROBE_PLAIN = 'visible'
    try {
      const env = scrubbedParentEnv()
      expect(env.DSH_SCRUB_PROBE).toBeUndefined()
      expect(env.dsh_scrub_probe_lower).toBeUndefined()
      expect(env.SCRUB_PROBE_TOKEN).toBeUndefined()
      expect(env.SCRUB_PROBE_PASSWORD).toBeUndefined()
      expect(env.SCRUB_PROBE_PLAIN).toBe('visible')
      expect(env.PATH).toBeDefined()
    } finally {
      delete process.env.DSH_SCRUB_PROBE
      delete process.env.dsh_scrub_probe_lower
      delete process.env.SCRUB_PROBE_TOKEN
      delete process.env.SCRUB_PROBE_PASSWORD
      delete process.env.SCRUB_PROBE_PLAIN
    }
  })
})
