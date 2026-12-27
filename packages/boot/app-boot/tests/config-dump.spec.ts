/**
 * `renderConfigDump` behavior: the offline composition must equal what
 * `boot()` mounts (same parser, same patch algorithm), print `!!js`
 * expressions verbatim, separate source-file runs with comment lines while
 * staying one loadable YAML document, and report skipped patches through
 * `warn` instead of failing — mirroring the Loader's boot-time warning for a
 * shared overlay whose row exists only on another surface.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { loadOverlayPatches, renderConfigDump, renderConfigTrace, type ConfigDumpTrace } from '../src/index.ts'

const NAME = 'dsh-test-bin'

const emptyTrace = (): ConfigDumpTrace => ({ base: '', layers: [], rows: [], unmatched: [] })

const tempRoots: string[] = []
afterAll(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-dump-'))
  tempRoots.push(dir)
  return dir
}

function writeBase(dir: string): string {
  const base = join(dir, 'base.yml')
  writeFileSync(base, [
    '- id: shared',
    '  name: ./noop.mjs',
    '  config:',
    '    value: base',
    '    key: !!js process.env.DSH_DUMP_SPEC',
    '- id: untouched',
    '  name: ./noop.mjs',
    '',
  ].join('\n'))
  return base
}

describe('renderConfigDump', () => {
  it('composes overlay layers in order, prints !!js verbatim, and labels each section with its source and patches', () => {
    const dir = tmp()
    const base = writeBase(dir)
    const surface = join(dir, 'surface.yml')
    writeFileSync(surface, [
      '- id: shared',
      '  config:',
      '    value: surface',
      '    key: !!js process.env.DSH_DUMP_SPEC',
      '- insert:',
      '    - id: surface-extra',
      '      name: ./noop.mjs',
      '',
    ].join('\n'))
    const user = join(dir, 'user.yml')
    writeFileSync(user, [
      '- id: surface-extra',
      '  config:',
      '    value: user',
      '',
    ].join('\n'))

    const dump = renderConfigDump(NAME, base, [
      { label: 'surface.yml', patches: loadOverlayPatches(NAME, surface) },
      { label: 'user.yml', patches: loadOverlayPatches(NAME, user) },
    ], () => {})
    // Comments do not break loadability: the dump parses as one document
    // equal to what boot() would mount.
    const parsed = parseEntryYaml(dump) as {
      id: string
      config?: Record<string, unknown>
    }[]
    expect(parsed).toEqual([
      {
        id: 'shared',
        name: './noop.mjs',
        config: { value: 'surface', key: { __jsExpr: 'process.env.DSH_DUMP_SPEC' } },
      },
      { id: 'untouched', name: './noop.mjs' },
      {
        id: 'surface-extra',
        name: pathToFileURL(join(dir, 'noop.mjs')).href,
        config: { value: 'user' },
      },
    ])
    // Unevaluated: the expression text round-trips as a !!js scalar.
    expect(dump).toContain('!!js process.env.DSH_DUMP_SPEC')
    // Source separators: origin file, plus every layer that changed the
    // row; an inserted row carries the inserting layer as its origin.
    expect(dump).toContain('# == base.yml, patched by surface.yml')
    expect(dump).toContain('# == base.yml\n- id: untouched')
    expect(dump).toContain('# == surface.yml, patched by user.yml\n- id: surface-extra')
    expect(dump.indexOf('# == base.yml, patched by surface.yml')).toBeLessThan(dump.indexOf('# == base.yml\n- id: untouched'))
  })

  it('explains only the layers that changed the final value of each top-level row', () => {
    const base = writeBase(tmp())
    const config = { nested: [[1], [2]] }
    const layers = [
      { label: 'surface.yml', patches: [
        { id: 'shared', config },
        { id: 'absent', config },
        { insert: [{ id: 'surface-extra', name: './noop.mjs' }] },
      ] },
      { label: 'same.yml', patches: [{ id: 'shared', config }] },
      { label: 'revert.yml', patches: [{ id: 'shared', config: {} }, { id: 'shared', config }] },
      { label: 'user.yml', patches: [{ id: 'shared', disabled: true }] },
    ]
    const trace = emptyTrace()
    const warnings: string[] = []
    const dump = renderConfigDump(NAME, base, layers, line => void warnings.push(line), trace)
    expect(dump).toBe(renderConfigDump(NAME, base, layers, () => {}))
    expect(trace.base).toBe('base.yml')
    expect(trace.layers).toEqual(['surface.yml', 'same.yml', 'revert.yml', 'user.yml'])
    expect(trace.rows).toEqual([
      { id: 'shared', origin: 'base.yml', patchedBy: ['surface.yml', 'user.yml'] },
      { id: 'untouched', origin: 'base.yml', patchedBy: [] },
      { id: 'surface-extra', origin: 'surface.yml', patchedBy: [] },
    ])
    expect(warnings).toEqual([`${NAME}: [surface.yml] patch: entry "absent" not found`])
    expect(trace.unmatched).toEqual(warnings)
    const text = renderConfigTrace(trace)
    expect(text).toContain('\n# -- explain --\n# base: base.yml\n')
    expect(text).toContain('#   1. surface.yml\n#   2. same.yml\n#   3. revert.yml\n#   4. user.yml')
    expect(text).toContain('#   shared: base.yml -> surface.yml -> user.yml')
    expect(text).toContain('#   surface-extra: inserted by surface.yml')
    expect(text).toContain('#   (1 more row unchanged from base.yml)')
    expect(text).toContain(`# skipped patches:\n#   ${warnings[0]}\n`)
    expect(parseEntryYaml(dump + text)).toEqual(parseEntryYaml(dump))
    expect(parseEntryYaml(dump + text)).toEqual([
      { id: 'shared', name: './noop.mjs', config, disabled: true },
      { id: 'untouched', name: './noop.mjs' },
      { id: 'surface-extra', name: './noop.mjs' },
    ])
  })

  it('distinguishes repeated ids by position, counts unchanged bundle rows and resets a reused trace', () => {
    const base = writeBase(tmp())
    const trace = emptyTrace()
    const layers = [
      { label: 'bundle', bundle: true, patches: [
        { insert: [{ id: 'shared', name: 'second' }, { id: 'bundle-row', name: 'third' }] },
        { id: 'absent', disabled: true },
      ] },
      { label: 'user.yml', patches: [{ id: 'shared', disabled: true }] },
      { label: 'user.yml', patches: [{ id: 'shared', disabled: true }] },
    ]
    const dump = renderConfigDump(NAME, base, layers, () => {}, trace)
    expect(trace.bundles).toEqual(['bundle'])
    expect(trace.layers).toEqual(['bundle', 'user.yml', 'user.yml'])
    expect(trace.unmatched).toEqual([`${NAME}: [bundle] patch: entry "absent" not found`])
    expect(trace.rows[0]).toEqual({ id: 'shared', origin: 'base.yml', patchedBy: [] })
    expect(trace.rows[2]).toEqual({ id: 'shared', origin: 'bundle', patchedBy: ['user.yml'] })
    const text = renderConfigTrace(trace)
    expect(text).toContain('#   shared: bundle -> user.yml')
    expect(text).toContain('#   bundle: 1 row')
    expect(text).not.toContain('#   bundle-row:')
    expect(text).toContain('#   (2 more rows unchanged from base.yml)')
    expect(parseEntryYaml(dump + text)).toEqual(parseEntryYaml(dump))
    renderConfigDump(NAME, base, [], () => {}, trace)
    expect(trace).toMatchObject({ layers: [], bundles: [], unmatched: [] })
    expect(trace.rows).toHaveLength(2)
    expect(renderConfigTrace(trace)).not.toContain('# skipped patches:')
  })

  it('keeps multiline labels, ids and every skipped-patch diagnostic inside YAML comments', () => {
    const dir = tmp()
    const base = writeBase(dir)
    const overlay = join(dir, 'overlay.yml')
    const id = 'first\n- id: extra'
    const label = 'overlay\r\n---\u0085line\u2028next\u2029end'
    writeFileSync(overlay, JSON.stringify([
      { insert: [{ name: 'anonymous' }, { id, name: 'multiline' }] },
      { id: 'shared', name: 'wrong' },
      { disabled: true },
      { id: 'shared', insert: [] },
      { id: 'absent', insert: [] },
    ]))
    const trace = emptyTrace()
    const warnings: string[] = []
    const dump = renderConfigDump(
      NAME, base, [{ label, patches: loadOverlayPatches(NAME, overlay) }],
      line => void warnings.push(line), trace,
    )
    expect(warnings).toEqual([
      `${NAME}: [${label}] patch: name mismatch for "shared" (expected "./noop.mjs", got "wrong"), skipping`,
      `${NAME}: [${label}] patch: id is required for non-insert patches`,
      `${NAME}: [${label}] patch insert: entry "shared" is not a group`,
      `${NAME}: [${label}] patch insert: entry "absent" not found`,
    ])
    expect(trace.unmatched).toEqual(warnings)
    const escaped = 'overlay\\r\\n---\\u0085line\\u2028next\\u2029end'
    expect(dump).toContain(`# == ${escaped}\n`)
    const text = renderConfigTrace(trace)
    expect(text).toContain(`#   (row 3): inserted by ${escaped}`)
    expect(text).toContain(`#   first\\n- id: extra: inserted by ${escaped}`)
    expect(text.trim().split('\n').every(line => line.startsWith('#'))).toBe(true)
    expect(text.split('\n').filter(line => line.startsWith(`#   ${NAME}: [${escaped}]`))).toHaveLength(4)
    expect(parseEntryYaml(dump + text)).toEqual(parseEntryYaml(dump))
    expect(parseEntryYaml(dump)).toEqual(expect.arrayContaining([{ name: 'anonymous' }, { id, name: 'multiline' }]))
    expect(trace.rows[2]?.id).toBeUndefined()
    expect(trace.rows[3]?.id).toBe(id)
    expect(trace.layers).toEqual([label])
  })

  it('preserves blank lines in block scalars before another group and at the end of both dumps', () => {
    const base = join(tmp(), 'base.yml')
    writeFileSync(base, '- id: first\n  name: plugin\n  config: |+\n    text\n\n')
    const last = { id: 'last', name: 'plugin', config: '  indented\n\n' }
    const layers = [{ label: 'overlay.yml', patches: [{ insert: [last] }] }]
    const expected = [{ id: 'first', name: 'plugin', config: 'text\n\n' }, last]
    const trace = emptyTrace()
    const dump = renderConfigDump(NAME, base, layers, () => {}, trace)
    expect(dump).toBe(renderConfigDump(NAME, base, layers))
    expect(parseEntryYaml(dump)).toEqual(expected)
    expect(parseEntryYaml(dump + renderConfigTrace(trace))).toEqual(expected)
  })

  it('renders an empty composition as an empty sequence in both dumps', () => {
    const base = join(tmp(), 'base.yml')
    writeFileSync(base, '[]\n')
    const trace = emptyTrace()
    const dump = renderConfigDump(NAME, base, [], () => {}, trace)
    expect(renderConfigDump(NAME, base, [])).toBe('[]\n')
    expect(parseEntryYaml(dump + renderConfigTrace(trace))).toEqual([])
  })

  it('groups contiguous rows with the same origin and patches under one separator', () => {
    const dir = tmp()
    const base = join(dir, 'base.yml')
    writeFileSync(base, [
      '- id: a',
      '  name: ./noop.mjs',
      '- id: b',
      '  name: ./noop.mjs',
      '',
    ].join('\n'))
    const dump = renderConfigDump(NAME, base, [], () => {})
    expect(dump.match(/# == base\.yml/g)).toHaveLength(1)
    expect(dump).toContain('# == base.yml\n- id: a')
  })

  it('composes all layers as one flattened patch list, exactly like boot()', () => {
    // boot() flattens every layer into ONE applyEntryPatches call. Children
    // supplied by a group `config` replacement join the id index, so a later
    // layer can patch them, and the dump lists that layer on the group row.
    const dir = tmp()
    const base = join(dir, 'base.yml')
    writeFileSync(base, [
      '- id: g',
      '  name: ./group.mjs',
      '  group: true',
      '  config: []',
      '',
    ].join('\n'))
    const warnings: string[] = []
    const trace = emptyTrace()
    const dump = renderConfigDump(NAME, base, [
      {
        label: 'a.yml',
        patches: [{ id: 'g', config: [{ id: 'child', name: './noop.mjs', config: { v: 1 } }] }],
      },
      { label: 'b.yml', patches: [{ id: 'child', config: { v: 2 } }] },
    ], line => void warnings.push(line), trace)
    expect(warnings).toEqual([])
    expect(trace.rows).toEqual([{ id: 'g', origin: 'base.yml', patchedBy: ['a.yml', 'b.yml'] }])
    expect(parseEntryYaml(dump + renderConfigTrace(trace))).toEqual(parseEntryYaml(dump))
    const parsed = parseEntryYaml(dump) as {
      config?: { config?: { v?: number } }[]
    }[]
    expect(parsed[0]?.config?.[0]?.config?.v).toBe(2)
    expect(dump).toContain('# == base.yml, patched by a.yml, b.yml\n- id: g')
  })

  it('keeps generated ids of anonymous replaced group children across layers', () => {
    const dir = tmp()
    const base = join(dir, 'base.yml')
    writeFileSync(base, '- id: g\n  name: ./group.mjs\n  group: true\n  config: []\n- id: other\n  name: ./noop.mjs\n')
    const patches = [{ id: 'g', config: [{ name: './noop.mjs' }] }]
    const dump = renderConfigDump(NAME, base, [
      { label: 'a.yml', patches },
      { label: 'b.yml', patches: [{ id: 'other', disabled: true }] },
    ], () => {})
    expect(dump).toContain('# == base.yml, patched by a.yml\n- id: g')
    expect(dump).toContain('# == base.yml, patched by b.yml\n- id: other')
    expect(patches).toEqual([{ id: 'g', config: [{ name: './noop.mjs' }] }])
  })

  it('keeps each layer\'s snapshot when a later layer inserts into a config array an earlier layer supplied', () => {
    const dir = tmp()
    const base = join(dir, 'base.yml')
    writeFileSync(base, '- id: x\n  name: ./group.mjs\n')
    const dump = renderConfigDump(NAME, base, [
      { label: 'a.yml', patches: [{ id: 'x', config: [] }] },
      { label: 'b.yml', patches: [{ id: 'x', group: true }] },
      { label: 'c.yml', patches: [{ id: 'x', insert: [{ id: 'child', name: './noop.mjs' }] }] },
    ], () => {})
    expect((parseEntryYaml(dump) as { config: unknown[] }[])[0]!.config).toEqual([{ id: 'child', name: './noop.mjs' }])
    expect(dump).toContain('# == base.yml, patched by a.yml, b.yml, c.yml\n- id: x')
  })

  it('drops the children of a replaced group config from the patch index', () => {
    const dir = tmp()
    const base = join(dir, 'base.yml')
    writeFileSync(base, '- id: g\n  name: ./group.mjs\n  group: true\n  config:\n    - id: child\n      name: ./noop.mjs\n')
    const warnings: string[] = []
    renderConfigDump(NAME, base, [
      { label: 'a.yml', patches: [{ id: 'g', config: [] }, { id: 'child', disabled: true }] },
    ], line => void warnings.push(line))
    expect(warnings).toEqual([`${NAME}: [a.yml] patch: entry "child" not found`])
  })

  it('reports a patch whose target row is absent through warn with its layer label and keeps composing', () => {
    const dir = tmp()
    const base = writeBase(dir)
    const overlay = join(dir, 'overlay.yml')
    writeFileSync(overlay, [
      '- id: only-on-another-surface',
      '  config:',
      '    value: ignored',
      '- id: shared',
      '  config:',
      '    value: patched',
      '',
    ].join('\n'))
    const warnings: string[] = []
    const dump = renderConfigDump(
      NAME, base,
      [{ label: 'overlay.yml', patches: loadOverlayPatches(NAME, overlay) }],
      line => void warnings.push(line),
    )
    expect(warnings).toEqual([`${NAME}: [overlay.yml] patch: entry "only-on-another-surface" not found`])
    const parsed = parseEntryYaml(dump) as { config?: { value?: string } }[]
    expect(parsed[0]?.config?.value).toBe('patched')
  })

  it('defaults its warn sink to one stderr line per skipped patch', () => {
    const dir = tmp()
    const base = writeBase(dir)
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      renderConfigDump(NAME, base, [{ label: 'x.yml', patches: [{ id: 'absent', config: {} }] }])
      expect(write).toHaveBeenCalledWith(`${NAME}: [x.yml] patch: entry "absent" not found\n`)
    } finally {
      write.mockRestore()
    }
  })

  it('fails loud on a missing, unparsable, or non-array base config', () => {
    const dir = tmp()
    expect(() => renderConfigDump(NAME, join(dir, 'absent.yml'), [], () => {}))
      .toThrow(new RegExp(`^${NAME}: failed to read config `))
    const invalid = join(dir, 'invalid.yml')
    writeFileSync(invalid, 'invalid: [unclosed\n')
    expect(() => renderConfigDump(NAME, invalid, [], () => {}))
      .toThrow(new RegExp(`^${NAME}: failed to parse config `))
    const scalar = join(dir, 'scalar.yml')
    writeFileSync(scalar, 'id: not-a-list\n')
    expect(() => renderConfigDump(NAME, scalar, [], () => {}))
      .toThrow('must be a top-level YAML array of entries')
  })
})
