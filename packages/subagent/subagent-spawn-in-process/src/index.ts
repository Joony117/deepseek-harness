/**
 * The in-process SPAWN subagent backend: registers a {@link SubagentProvider} on
 * `ctx.subagents` that runs each child as a fresh child {@link Agent} on the same cordis
 * context (its own session, own system prompt, zero parent context). The cheapest transport,
 * reusing the agent factory's quiescent teardown.
 * @module @deepseek-ai/dsh-subagent-spawn-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SubagentCapabilities, SubagentMessageLimits, SubagentProvider } from '@deepseek-ai/dsh-subagent'

/** Cordis plugin name. */
export const name = 'subagent-spawn-in-process'
/** Services required to register the provider. */
export const inject = ['subagents']

/** Registry name and optional limits per claimed host or direct-parent message. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `spawn`). */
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
  providerName: z.string().default('spawn'),
  maxSteps: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  deadlineMs: z.number().step(1).min(1).max(2 ** 31 - 1),
  stallMs: z.number().step(1).min(1).max(2 ** 31 - 1),
})

/** A fresh child can select its own preset and override the parent model route. */
class SpawnInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: true,
    depthLimit: true,
  }
  // Context contract: a spawned child starts fresh — it never sees the parent conversation.
  readonly inheritsParentContext = false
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
  ctx.subagents.registerProvider(new SpawnInProcessProvider(providerName, Object.freeze(limits)))
}
