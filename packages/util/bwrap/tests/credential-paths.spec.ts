/** The credential locations of one host: both harness homes, document backups, link targets, and accounts without a home. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bwrapProfileArgs, credentialPaths } from '@deepseek-ai/dsh-util-bwrap'

const account = vi.hoisted(() => ({ home: (): string => '' }))
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => account.home() }))

/** One path whose status reads as the null device, which Windows cannot reach through a link. */
const device = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, statSync: (path: string) => actual.statSync(path === device.path ? devNull : path) }
})

let base: string
let home: string
let dshHome: string
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-credential-paths-')))
  home = join(base, 'home')
  dshHome = join(base, 'dsh')
  mkdirSync(home)
  mkdirSync(dshHome)
  account.home = () => home
  vi.stubEnv('DSH_HOME', dshHome)
})
afterEach(() => {
  vi.unstubAllEnvs()
  device.path = ''
  rmSync(base, { recursive: true, force: true })
})

describe('credentialPaths', () => {
  it('names both harness homes and every tool credential, existing or not', () => {
    expect(credentialPaths()).toEqual({
      dshHomes: [dshHome, join(home, '.dsh')],
      harness: [
        join(dshHome, '.env'), join(dshHome, '.credentials.yaml'),
        join(home, '.dsh', '.env'), join(home, '.dsh', '.credentials.yaml'),
      ],
      host: [
        '.ssh', '.aws', '.gnupg', '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc',
        join('.docker', 'config.json'), join('.kube', 'config'),
      ].map(name => join(home, name)),
    })
  })

  it('lists a home once when DSH_HOME names the default', () => {
    vi.stubEnv('DSH_HOME', '')
    expect(credentialPaths().dshHomes).toEqual([join(home, '.dsh')])
  })

  it('adds the document backups and staging entries present beside it, not other files', () => {
    for (const name of ['.credentials.yaml', '.credentials.yaml.bak-1', '.credentials.yaml.tmp', 'settings.yaml', '.env.example']) {
      writeFileSync(join(dshHome, name), '')
    }
    expect(credentialPaths().harness.filter(path => path.startsWith(dshHome)).sort()).toEqual([
      '.credentials.yaml', '.credentials.yaml.bak-1', '.credentials.yaml.tmp', '.env',
    ].map(name => join(dshHome, name)))
  })

  it('follows links, so the enforcing layers compare the path the kernel opens', () => {
    const vault = join(base, 'vault')
    mkdirSync(vault)
    symlinkSync(vault, join(home, '.ssh'), 'junction')
    expect(credentialPaths().host).toContain(vault)
    expect(credentialPaths().host).not.toContain(join(home, '.ssh'))
  })

  it.each([
    ['throws', () => { throw new Error('no password entry') }],
    ['is blank', () => ''],
  ])('names only the configured harness home when the OS home lookup %s', (_case, lookup) => {
    account.home = lookup
    expect(credentialPaths()).toEqual({
      dshHomes: [dshHome], harness: [join(dshHome, '.env'), join(dshHome, '.credentials.yaml')], host: [],
    })
  })
})

describe('bwrap credential mounts', () => {
  /** The arguments between the fixed base profile and the workspace-write mounts. */
  function masks(mode: 'read-only' | 'workspace-write', workspaceRoot = '/ws'): string[] {
    const args = bwrapProfileArgs({ mode, workspaceRoot })
    const start = args.indexOf('--die-with-parent') + 1
    const end = args.findIndex((arg, index) => arg === '--tmpfs' && args[index + 1] === '/tmp')
    return args.slice(start, end === -1 ? undefined : end)
  }

  beforeEach(() => {
    writeFileSync(join(dshHome, '.credentials.yaml'), 'secret')
    writeFileSync(join(home, '.netrc'), 'secret')
    mkdirSync(join(home, '.ssh'))
  })

  it.each(['read-only', 'workspace-write'] as const)('%s hides existing files behind /dev/null and directories behind an empty read-only mount', (mode) => {
    expect(masks(mode)).toEqual([
      '--ro-bind', '/dev/null', join(dshHome, '.credentials.yaml'),
      '--tmpfs', join(home, '.ssh'), '--remount-ro', join(home, '.ssh'),
      '--ro-bind', '/dev/null', join(home, '.netrc'),
    ])
  })

  it('mounts the workspace after the credential mounts, so a fixture inside a writable root stays usable', () => {
    const args = bwrapProfileArgs({ mode: 'workspace-write', workspaceRoot: home })
    expect(args.slice(-3)).toEqual(['--bind', home, home])
    expect(args.indexOf(join(home, '.ssh'))).toBeLessThan(args.length - 3)
  })

  it('mounts nothing over a credential path that is a device', () => {
    device.path = join(home, '.netrc')
    expect(masks('read-only')).not.toContain(device.path)
  })

  it.skipIf(process.platform === 'win32')('leaves a credential path linked to a device alone, so /dev/null stays writable', () => {
    symlinkSync('/dev/null', join(home, '.npmrc'))
    expect(credentialPaths().host).toContain('/dev/null')
    expect(masks('read-only').filter(arg => arg === '/dev/null')).toHaveLength(2)
  })
})
