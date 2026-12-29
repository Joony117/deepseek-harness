import { afterEach, expect, it, vi } from 'vitest'
import { profile } from '../src/details.ts'

afterEach(() => { vi.unstubAllEnvs() })

it('withholds a cloud avatar even for an allowed profile response', () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'platform.deepseek.com')
  const picture = 'https://example.test/avatar.png'
  expect(profile({ email: '', id_profile: { name: 'User', picture } }).avatarUrl).toBeNull()
})

it.each([undefined, null, '', 'https://example.test/avatar.png'])('projects Platform picture %s', (picture) => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'example.test')
  expect(profile({ id: 'user', email: 'masked@example.test', id_profile: { name: 'User', picture } }).avatarUrl)
    .toBe(picture || null)
})

it('projects missing display fields and empty contact values as null', () => {
  expect(profile({ email: '' })).toEqual({ id: null, avatarUrl: null, name: null, contact: null })
  expect(profile({ email: '', id_profile: { name: '' } }).name).toBeNull()
})
