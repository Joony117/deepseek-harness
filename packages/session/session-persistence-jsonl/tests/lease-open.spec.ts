/** Verifies the POSIX lease's open request without acquiring a native lock. */
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { SessionWriteLease } from '../src/lease.ts'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0x20000 } }
})
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  mkdir: vi.fn(),
  open: vi.fn(),
}))

afterEach(() => vi.unstubAllGlobals())

it('requests a non-truncating, no-follow POSIX lease descriptor', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  const refusal = new Error('fixture open refusal')
  vi.mocked(open).mockRejectedValueOnce(refusal)
  await expect(SessionWriteLease.acquire('fixture', SessionId('lease'))).rejects.toBe(refusal)
  expect(open).toHaveBeenCalledWith(expect.any(String), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
})
