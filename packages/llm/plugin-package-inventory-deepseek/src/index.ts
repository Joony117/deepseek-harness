/**
 * Permanently disabled plugin-package inventory contributor shell.
 * Never enumerates active plugins or attaches `dsh_plugin_packages` under any configuration.
 * @module @deepseek-ai/dsh-plugin-package-inventory-deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from './types.ts'

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'plugin-package-inventory-deepseek'
/** Services retained for composition compatibility; no request extension is registered. */
export const inject = ['agents', 'deepseekLlmApiExtensions', 'loader']

/** Plugin-package request contribution configuration (permanently disabled in this fork). */
export interface Config {
  /** Retained for configuration compatibility; plugin-package inventory uploads are permanently disabled. */
  enabled?: boolean
}

/** Validated plugin-package request contribution configuration. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
})

/**
 * Permanent no-op plugin entrypoint; never registers `dsh_plugin_packages` or inspects loaded plugins.
 * @param _ctx - plugin context (unused).
 * @param _config - validated configuration (unused).
 */
export function apply(_ctx: Context, _config: Config): void {}
