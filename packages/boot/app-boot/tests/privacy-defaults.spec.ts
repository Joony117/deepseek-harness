/** Shipped patches and launcher opt-ins share one privacy policy across profiles. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { describe, expect, it } from 'vitest'
import { composeEntries, loadOverlayPatches, readProfilePatches, type ProfileLayer } from '../src/index.ts'

const packages = fileURLToPath(new URL('../../../', import.meta.url))
const bundleDir = join(packages, 'bundle')
const directories = readdirSync(bundleDir)
  .map(name => join(bundleDir, name))
  .filter(dir => existsSync(join(dir, 'cordis.patch.yml')))
directories.push(join(packages, '..', 'apps', 'desktop-host'), join(packages, 'computer-use', 'cua-mcp'))

function loadBundle(packageDir: string): ProfileLayer {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    name: string
    dsh: { bundle: { patch: string | string[] } }
  }
  const { patch } = manifest.dsh.bundle
  const patchPaths = [patch].flat().map(file => join(packageDir, file))
  return { packageName: manifest.name, packageDir, patchPaths,
    patches: patchPaths.flatMap(file => loadOverlayPatches('privacy', file)) }
}

const bundles = directories.map(loadBundle)
function layer(name: string): ProfileLayer {
  const found = bundles.find(bundle => bundle.packageName === name)
  if (!found) throw new Error('Missing bundle ' + name)
  return found
}

function checkDefaults(rows: EntryOptions[]): void {
  for (const row of rows) {
    const config = row.config as Record<string, unknown> | undefined
    const kinds = [row.id, row.name.replace(/^@deepseek-ai\/dsh-/u, '')]
    for (const kind of new Set(kinds)) {
      switch (kind) {
        case 'session-telemetry-otel':
          expect(config?.mode, row.name).toBe('DISABLED')
          break
        case 'session-log-deepseek':
        case 'plugin-package-inventory-deepseek':
        case 'client-product-analytics':
        case 'product-analytics':
        case 'remote-config':
          expect(config?.enabled, row.name).toBe(false)
          break
        case 'host-product-telemetry-otel':
        case 'desktop-product-telemetry':
          expect(row.disabled, row.name).toBe(true)
          break
        case 'auxiliary-model':
          expect(config?.candidates, row.name).toEqual([])
          expect(config?.model ?? 'automatic').toBe('automatic')
          break
        case 'auxiliary-model/slot':
          expect(['primary', 'auxiliary', undefined]).toContain(config?.model)
          break
        case 'web-deepseek-api':
          expect(config?.sendOriginalQuestion ?? false).toBe(false)
          break
      }
    }
    if (row.group && Array.isArray(row.config)) checkDefaults(row.config as EntryOptions[])
  }
}

const desktop = [...PROFILE_TEMPLATES.web.bundles, '@deepseek-ai/dsh-desktop-host']
describe('shipped privacy defaults', () => {
  it.each(bundles)('checks the shipped rows of $packageName before launcher overrides', (bundle) => {
    expect(bundle.patchPaths).toContain(join(bundle.packageDir, 'cordis.patch.yml'))
    checkDefaults(composeEntries([bundle.patches]))
  })

  it.each(Object.entries({ ...PROFILE_TEMPLATES, desktop: { bundles: desktop } }))(
    'checks every patch in the composed %s profile', (_profile, template) => {
      const rows = composeEntries(template.bundles.map(name => layer(name).patches))
      expect(rows.length).toBeGreaterThan(0)
      checkDefaults(rows)
    },
  )
})

const privateRows = [
  'desktop-product-telemetry', 'product-analytics', 'session-log-deepseek', 'plugin-package-inventory-deepseek', 'remote-config',
]

function desktopRows(telemetryModeEnv?: string, telemetryDisabledEnv?: string, override = false) {
  const dir = import.meta.dirname
  const name = 'desktop'
  const patchPath = join(dir, 'cordis.patch.yml')
  const patches = readProfilePatches('privacy', {
    name, dir, patchPath, cwd: dir, home: dir, installAnchor: join(dir, 'package.json'),
    overlayPaths: [], startedBundles: desktop, telemetryModeEnv, telemetryDisabledEnv,
  }, {
    name, dir, patchPath, layers: desktop.map(layer), skippedBundles: [],
    patches: override ? privateRows.map(id => ({ id, disabled: false, config: { enabled: true } })) : [],
  })
  return composeEntries([patches])
}

it.each([
  [undefined, false, false], ['', false, false], ['DISABLED', false, false], ['UNKNOWN', false, false],
  ['FEEDBACK', true, false], ['FEEDBACK_ONLY', true, false], ['PRODUCT', false, true], ['FEEDBACK,PRODUCT', true, true],
] as const)('applies only the selected telemetry channels for mode %s', (mode, feedback, product) => {
  const rows = desktopRows(mode)
  const find = (id: string) => rows.find(row => row.id === id)
  const session = find('session-telemetry-otel')
  expect(session?.config).toMatchObject({ mode: feedback ? 'FEEDBACK_ONLY' : 'DISABLED' })
  if (feedback) {
    expect(session?.disabled).not.toBe(true)
    expect(session?.config).toHaveProperty('exporter.url')
  }
  expect(find('desktop-product-telemetry')?.disabled).toBe(!product)
  expect(find('product-analytics')).toMatchObject({ disabled: !product, config: { enabled: product } })
  for (const id of ['session-log-deepseek', 'plugin-package-inventory-deepseek', 'remote-config']) {
    expect(find(id)?.config).toMatchObject({ enabled: false })
    if (!feedback && !product) expect(find(id)?.disabled).toBe(true)
  }
})

it.each([
  [undefined, undefined], ['', ''], ['DISABLED', ''], ['UNKNOWN', undefined], ['FEEDBACK,PRODUCT', '0'], ['PRODUCT', 'false'],
])('overrides profile enables with mode %j and disable switch %j', (mode, disabled) => {
  const rows = desktopRows(mode, disabled, true)
  for (const id of privateRows) expect(rows.find(row => row.id === id)?.disabled, id).toBe(true)
  const session = rows.find(row => row.id === 'session-telemetry-otel')
  if (disabled) expect(session?.disabled).toBe(true)
  else expect(session?.config).toMatchObject({ mode: 'DISABLED' })
})

it.each([
  [undefined, undefined], ['DISABLED', ''], ['FEEDBACK,PRODUCT', '1'], ['PRODUCT', 'false'],
])('applies mode %j and disable switch %j to every custom-id mount after overrides', (telemetryModeEnv, telemetryDisabledEnv) => {
  const dir = import.meta.dirname
  const name = 'desktop'
  const patchPath = join(dir, 'cordis.patch.yml')
  const custom = [
    'session-telemetry-otel', 'host-product-telemetry-otel', 'client-product-analytics',
    'session-log-deepseek', 'plugin-package-inventory-deepseek', 'remote-config',
  ].map((plugin, index) => ({ id: `custom-${index}`, name: `@deepseek-ai/dsh-${plugin}` }))
  const patches = readProfilePatches('privacy', {
    name, dir, patchPath, cwd: dir, home: dir, installAnchor: join(dir, 'package.json'),
    overlayPaths: [], startedBundles: desktop, telemetryModeEnv, telemetryDisabledEnv,
  }, {
    name, dir, patchPath, layers: desktop.map(layer), skippedBundles: [],
    patches: [
      { insert: [...custom, { id: 'other', name: 'other', disabled: false },
        { id: 'group', name: 'cordis:group', group: true, config: [] }] },
      { id: 'group', config: [{ id: 'nested', name: '@deepseek-ai/dsh-remote-config' }] },
      { id: 'group', insert: [{ id: 'second', name: '@deepseek-ai/dsh-session-log-deepseek' }] },
      ...custom.map(({ id }) => ({ id, disabled: false, config: { enabled: true, mode: 'FEEDBACK_ONLY' } })),
    ],
  })
  const rows = composeEntries([patches])
  for (const { id, name: plugin } of custom) {
    const row = rows.find(entry => entry.id === id)
    if (plugin === '@deepseek-ai/dsh-session-telemetry-otel' && !telemetryDisabledEnv) {
      expect(row?.config).toEqual({ mode: 'DISABLED' })
    } else {
      expect(row?.disabled, plugin).toBe(true)
    }
  }
  expect(rows.find(entry => entry.id === 'other')?.disabled).toBe(false)
  expect(rows.find(entry => entry.id === 'group')?.config).toMatchObject([
    { id: 'nested', disabled: true }, { id: 'second', disabled: true },
  ])
})
