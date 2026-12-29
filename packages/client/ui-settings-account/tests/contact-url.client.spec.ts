/** User-selected forms preserve their destination without hidden profile data. */
import { expect, it } from 'vitest'
import { ContactConfig } from '../src/contact-config.ts'
import { contactUrl } from '../src/client/contact-url.ts'

it('opens the Feishu questionnaire without form metadata, even with a configured source', () => {
  const url = new URL(contactUrl(ContactConfig({ contactSource: 'app_harness' })))
  expect(url.origin).toBe('https://trtgsjkv6r.feishu.cn')
  expect(url.pathname).toBe('/share/base/form/shrcnlCoGElW7MQznGy9r3YYXcg')
  expect(new URL(ContactConfig({}).contactFormUrl).search).toBe('')
  expect(url.search).toBe('')
  expect(url.hash).toBe('')
})

it('keeps configured form options but strips identifying query, fragment and userinfo fields', () => {
  const form = new URL('https://old:context@example.test/form/?campaign=support&lang=fr#prefill_uid=old')
  for (const field of ['uid', 'user_id', 'device_id', 'device_info', 'hardware', 'os_version', 'device_brand',
    'app_locale', 'screen_resolution', 'app_version', 'device_model', 'harness_version', 'source', 'cpu', 'memory_gib',
    'deviceId', 'userId', 'accountID', 'user_agent', 'platform', 'app_arch', 'os', 'gpu', 'ram', 'totalMemory', 'architecture', 'machine_id']) {
    form.searchParams.append(field, 'stale')
    form.searchParams.append(`prefill_${field}`, 'stale')
    form.searchParams.append(`hide_${field}`, '1')
  }
  form.searchParams.append('PREFILL_UID', 'another')
  form.searchParams.append('prefill_uid', 'duplicate')
  const url = contactUrl(ContactConfig({ contactFormUrl: form.href, contactSource: 'user&admin=1' }))
  expect(url).toBe('https://example.test/form/?campaign=support&lang=fr')
})

it.each(['javascript:alert(1)', 'http://example.test/form/', 'file:///form'])('rejects %s as a form destination', (contactFormUrl) => {
  expect(() => ContactConfig({ contactFormUrl })).toThrow()
})
