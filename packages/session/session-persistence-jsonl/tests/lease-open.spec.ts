/** Verify lease open flags without acquiring a native lock. */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function expectOpen(flags: string | number): Promise<void> {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  const refusal = new Error('fixture open refusal')
  vi.mocked(open).mockRejectedValueOnce(refusal)
  await expect(SessionWriteLease.acquire('fixture', brandString<SessionId>('lease'))).rejects.toBe(refusal)
  expect(open).toHaveBeenCalledWith(expect.any(String), flags, 0o600)
}

it('requests a non-truncating, no-follow POSIX lease descriptor', async () => {
  await expectOpen(constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW)
})

it('uses a non-truncating string flag in a worker without O_NOFOLLOW', async () => {
  const noFollow = constants.O_NOFOLLOW
  Reflect.deleteProperty(constants, 'O_NOFOLLOW')
  try {
    await expectOpen('a')
  } finally {
    Object.assign(constants, { O_NOFOLLOW: noFollow })
  }
})
