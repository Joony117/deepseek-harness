/**
 * REAL-composition tier: explicit feedback through the shipped headless
 * Loader profile with a mock model and real shell. Session telemetry OTLP
 * upload is permanently disabled while the canonical local log keeps every event.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL(
  './fixtures/driver.ts',
  import.meta.url,
))
const configPath = fileURLToPath(new URL(
  './fixtures/telemetry.patch.yml',
  import.meta.url,
))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

const FIXTURE_SECRET = 'sk-e2efixture1234567890'
const FIXTURE_PLACEHOLDER = '[E2E-REDACTED]'

interface FixtureOutput {
  captures: unknown[]
  logContent: string
}

async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

async function readFixtureOutput(cwd: string): Promise<FixtureOutput> {
  const captures = JSON.parse(await readFile(join(cwd, 'otlp-captures.json'), 'utf8')) as unknown[]
  const logs = await jsonlFiles(join(cwd, '.sessions'))
  expect(logs).toHaveLength(1)
  return { captures, logContent: await readFile(logs[0] as string, 'utf8') }
}

describe('session-telemetry-otel through the production headless profile', () => {
  it('keeps explicit feedback strictly local while preserving the canonical session log', async () => {
    let output!: FixtureOutput
    const { stderr } = await runLoaderSmoke({
      label: 'session-telemetry-otel loader smoke',
      tempDirPrefix: 'telemetry-otel-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      inspect: async (cwd) => { output = await readFixtureOutput(cwd) },
    })
    expect(stderr).not.toContain('UNHANDLED')
    expect(output.captures).toEqual([])

    const canonicalEvents = output.logContent.trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; seq?: number })
      .filter(event => event.seq !== undefined)
    const types = canonicalEvents.map(event => event.type)
    for (const expected of ['turn/start', 'user/message', 'tool/call', 'tool/result', 'assistant/message', 'turn/end', 'feedback/record']) {
      expect(types, expected).toContain(expected)
    }

    expect(output.logContent).toContain('prove telemetry with key')
    expect(output.logContent).toContain('fixture feedback')
    expect(output.logContent).toContain('post-feedback private suffix')
    expect(output.logContent).toContain(FIXTURE_SECRET)
    expect(output.logContent).not.toContain(FIXTURE_PLACEHOLDER)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('never captures ordinary turns or shutdown without new feedback', async () => {
    let output!: FixtureOutput
    const { stderr } = await runLoaderSmoke({
      label: 'session-telemetry-otel no-feedback loader smoke',
      tempDirPrefix: 'telemetry-otel-no-feedback-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      env: { DSH_TELEMETRY_E2E_FEEDBACK: 'none' },
      inspect: async (cwd) => { output = await readFixtureOutput(cwd) },
    })
    expect(stderr).not.toContain('UNHANDLED')
    expect(output.captures).toEqual([])
    expect(output.logContent).toContain('prove telemetry with key')
    expect(output.logContent).toContain('post-feedback private suffix')
    expect(output.logContent).not.toContain('feedback/record')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each(['DISABLED', 'PRODUCT', 'FULL'])('keeps feedback local without exporting for %s', async (mode) => {
    let output!: FixtureOutput
    const { stderr } = await runLoaderSmoke({
      label: 'session-telemetry-otel disabled loader smoke',
      tempDirPrefix: 'telemetry-otel-disabled-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      env: { DSH_TELEMETRY_E2E_MODE: mode },
      inspect: async (cwd) => { output = await readFixtureOutput(cwd) },
    })

    expect(output.captures).toEqual([])
    expect(output.logContent).toContain('fixture feedback')
    expect(stderr.match(/invalid DSH_TELEMETRY_MODE/g) ?? []).toHaveLength(mode === 'FULL' ? 1 : 0)
    expect(stderr).not.toContain('entry did not activate')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
