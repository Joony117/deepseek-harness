/** Native backend check that confined commands cannot read the harness credentials document. */
import { spawnSync } from 'node:child_process'
import { realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'

/**
 * Read a disposable harness home through a native backend. The home lies beside the workspace, so
 * neither a workspace bind nor a temporary mount decides the result.
 * @param provider - selected native sandbox backend.
 * @param directory - fixture allocator whose caller owns cleanup.
 * @returns completion after checking the hidden document and its readable neighbour in both confined modes.
 */
export async function checkCredentialReads(provider: LocalSandboxProvider, directory: (base: string) => Promise<string>): Promise<void> {
  const workspaceRoot = realpathSync.native(await directory(homedir()))
  const dshHome = realpathSync.native(await directory(homedir()))
  writeFileSync(join(dshHome, '.credentials.yaml'), 'dsh-secret', { mode: 0o600 })
  writeFileSync(join(dshHome, 'settings.yaml'), 'dsh-settings')
  vi.stubEnv('DSH_HOME', dshHome)
  try {
    for (const mode of ['read-only', 'workspace-write'] as const) {
      const confined = await provider.confine(
        ['bash', '-c', 'cat "$0/settings.yaml"; cat "$0/.credentials.yaml"', dshHome], { mode, workspaceRoot },
      )
      const result = spawnSync(confined.argv[0]!, confined.argv.slice(1), { encoding: 'utf8', timeout: 30_000 })
      expect(result.error).toBeUndefined()
      expect(result.stdout, result.stderr).toBe('dsh-settings')
    }
  } finally {
    vi.unstubAllEnvs()
  }
}
