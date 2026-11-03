/**
 * In-process provider whose children inherit the parent's completed steps.
 * @module @deepseek-ai/dsh-subagent-fork-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SubagentCapabilities, SubagentMessageLimits, SubagentProvider } from '@deepseek-ai/dsh-subagent'

/** Cordis plugin name. */
export const name = 'subagent-fork-in-process'
/** Services required to register the provider. */
export const inject = ['subagents']

/** Registry name and optional limits per claimed host or direct-parent message. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `fork`). */
  providerName: string
  /** Maximum step entries per message. Omit for unlimited steps. */
  maxSteps?: number
  /** Running milliseconds per message, renewed on claim. Omit for no deadline. */
  deadlineMs?: number
  /** Running milliseconds without a new step proposal, including tool waits. Omit for no stall limit. */
  stallMs?: number
}

/** Positive integer limits with delays in the timer range. */
export const Config: z<Config> = z.object({
  providerName: z.string().default('fork'),
  maxSteps: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  deadlineMs: z.number().step(1).min(1).max(2 ** 31 - 1),
  stallMs: z.number().step(1).min(1).max(2 ** 31 - 1),
})

/** A fork inherits the parent preset and can override the model route. */
class ForkInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: false,
    depthLimit: true,
  }
  readonly inheritsParentContext = true
  readonly continuable = true

  constructor(readonly name: string, readonly messageLimits: SubagentMessageLimits) {}
}

/**
 * Register the provider for the lifetime of this plugin.
 * @param ctx - context owning the registration.
 * @param config - provider name and execution limits.
 */
export function apply(ctx: Context, config: Config): void {
  const { providerName, ...limits } = config
  ctx.subagents.registerProvider(new ForkInProcessProvider(providerName, Object.freeze(limits)))
}
