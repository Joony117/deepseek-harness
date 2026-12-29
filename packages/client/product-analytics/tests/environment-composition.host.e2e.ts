import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { runLoaderSmoke, LOADER_SMOKE_TEST_TIMEOUT_MS } from '@deepseek-ai/dsh-loader-smoke'

it('never exports system metadata or product analytics events through Loader and OTLP', async () => {
  const driver = resolve(import.meta.dirname, 'fixtures/environment.host.ts')
  let captured: unknown
  const attribute = z.object({ key: z.string(), value: z.object({
    stringValue: z.string().optional(), intValue: z.number().optional(),
  }).strict() })
  const record = z.object({ eventName: z.string(), attributes: z.array(attribute) })
  const batch = z.object({ resourceLogs: z.array(z.object({ scopeLogs: z.array(z.object({ logRecords: z.array(record) })) })) })
  const schema = z.object({ captures: z.array(batch), reference: z.record(z.string(), z.union([z.string(), z.number()])) })
  await runLoaderSmoke({
    label: 'Desktop environment attributes', tempDirPrefix: 'product-environment-',
    binScript: driver, libBinScript: driver,
    env: { DSH_TELEMETRY_DISABLED: '', DSH_TELEMETRY_MODE: 'PRODUCT' },
    configPath: resolve(import.meta.dirname, 'fixtures/environment.patch.yml'),
    tsconfigPath: resolve(import.meta.dirname, '../../../../tsconfig.base.json'),
    inspect: async (cwd) => { captured = JSON.parse(await readFile(resolve(cwd, 'captures.json'), 'utf8')) },
  })
  const result = schema.parse(captured)
  const records = result.captures.flatMap(batch => batch.resourceLogs
    .flatMap(resource => resource.scopeLogs.flatMap(scope => scope.logRecords)))
  expect(records).toEqual([])
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
