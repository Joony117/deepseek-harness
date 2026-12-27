/** Verify lease open flags without acquiring a native lock. */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SessionWriteLease } from '../src/lease.ts'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 } }
})
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  lstat: vi.fn(),
  mkdir: vi.fn(),
  open: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function expectOpen(flags: string | number): Promise<void> {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error('absent'), { code: 'ENOENT' }))
  const refusal = new Error('fixture open refusal')
  vi.mocked(open).mockRejectedValueOnce(refusal)
  await expect(SessionWriteLease.acquire('fixture', brandString<SessionId>('lease'))).rejects.toBe(refusal)
  expect(open).toHaveBeenCalledWith(expect.any(String), flags, 0o600)
}

it('requests a nonblocking, non-truncating, no-follow POSIX lease descriptor', async () => {
  await expectOpen(constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK)
})

it('refuses a FIFO lock without opening it for writing', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  vi.mocked(lstat, { partial: true }).mockResolvedValueOnce({ isFile: () => false, isFIFO: () => true })
  await expect(SessionWriteLease.acquire('fixture', brandString<SessionId>('fifo')))
    .rejects.toMatchObject({ code: 'SESSION_DELETE_UNSAFE' })
  expect(open).not.toHaveBeenCalled()
})

it('closes a descriptor replaced by a nonregular file before locking', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  vi.mocked(lstat, { partial: true }).mockResolvedValueOnce({ isFile: () => true })
  const close = vi.fn(async () => {})
  vi.mocked(open, { partial: true }).mockResolvedValueOnce({
    stat: vi.fn().mockResolvedValue({ isFile: () => false }), close,
  })
  await expect(SessionWriteLease.acquire('fixture', brandString<SessionId>('changed')))
    .rejects.toMatchObject({ code: 'SESSION_DELETE_UNSAFE' })
  expect(close).toHaveBeenCalledOnce()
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
