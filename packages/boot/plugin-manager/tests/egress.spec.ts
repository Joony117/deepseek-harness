/** Closed-by-default host admission for package and market operations. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { isUrlDestinationAllowed } from '@deepseek-ai/dsh-http-proxy'
import { parseInstallSpec } from '../src/install-spec.ts'
import { allowedNpmFileSource, allowedPackageSource, allowedRegistry, isAllowedEgressHost, isLocalOnlyMode } from '../src/egress.ts'

it.each([undefined, '', '1', 'yes', 'disabled', '00'])('keeps plugin egress local for %s', (mode) => {
  const env = { DSH_LOCAL_ONLY: mode }
  expect(isLocalOnlyMode(env)).toBe(true)
  expect(isAllowedEgressHost('registry.npmjs.org', env)).toBe(false)
})

it.each(['0', ' OFF ', ' FaLsE '])('opts in to remote plugin requests with %s', (mode) => {
  const env = { DSH_LOCAL_ONLY: mode }
  expect(isLocalOnlyMode(env)).toBe(false)
  expect(isAllowedEgressHost('registry.npmjs.org', env)).toBe(true)
})

it('matches loopback IPs and whole allowlisted hosts only', () => {
  const env = { DSH_EGRESS_ALLOW_HOSTS: 'Mirror.EXAMPLE, npm.test\n git.example' }
  for (const host of ['localhost', 'dev.LOCALHOST', '127.0.0.1', '127.255.255.254', '::1', '[::1]',
    '::ffff:127.7.6.5', '[::ffff:7f01:1]', 'mirror.example', 'NPM.test', 'git.example']) {
    expect(isAllowedEgressHost(host, env), host).toBe(true)
  }
  for (const host of ['', '127.1.2.999', '127.0.0.1.example', 'localhost.example', 'evillocalhost', '::ffff:128.0.0.1',
    'mirror.example.invalid', 'a.npm.test', 'git.example@remote.test', 'example.org', '192.168.0.1']) {
    expect(isAllowedEgressHost(host, env), host).toBe(false)
  }
})

it.each([
  { rule: '*.example.com', url: 'https://sub.example.com', allowed: true },
  { rule: '*.example.com', url: 'https://example.com', allowed: false },
  { rule: 'api.example.com:443', url: 'https://api.example.com', allowed: true },
  { rule: 'api.example.com:8443', url: 'https://api.example.com', allowed: false },
  { rule: 'api.example.com:8443', url: 'https://api.example.com:8443', allowed: true },
])('checks registries and direct sources at $url against $rule', ({ rule, url, allowed }) => {
  onTestFinished(() => { vi.unstubAllEnvs() })
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', rule)
  expect(isUrlDestinationAllowed(url)).toBe(allowed)
  expect(allowedRegistry(url)).toBe(allowed)
  expect(allowedPackageSource(parseInstallSpec(url + '/plugin.tgz'))).toBe(allowed)
  expect(allowedPackageSource(parseInstallSpec('git+' + url + '/team/plugin.git'))).toBe(allowed)
})

it('applies each transport port to Git shorthands and npm file sources', () => {
  onTestFinished(() => { vi.unstubAllEnvs() })
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'github.com:443 unpkg.com:443 cdn.jsdelivr.net:8443')
  expect(allowedNpmFileSource('unpkg')).toBe(true)
  expect(allowedNpmFileSource('jsdelivr')).toBe(false)
  expect(allowedPackageSource(parseInstallSpec('github:team/plugin'))).toBe(true)
  expect(allowedPackageSource(parseInstallSpec('git@github.com:team/plugin.git'))).toBe(false)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'github.com:22')
  expect(allowedPackageSource(parseInstallSpec('git@github.com:team/plugin.git'))).toBe(true)
  expect(allowedPackageSource(parseInstallSpec('git+ssh://git@github.com/team/plugin.git'))).toBe(true)
  expect(allowedPackageSource(parseInstallSpec('github:team/plugin'))).toBe(false)
})

it('admits a Git repository on disk while rejecting network file shares', () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  expect(allowedPackageSource(parseInstallSpec('git+file:///local/repo.git'))).toBe(true)
  for (const url of ['git+file://remote.example/share/repo.git', 'git+file:////remote.example/share/repo.git']) {
    expect(allowedPackageSource(parseInstallSpec(url))).toBe(false)
  }
})
