/** Real compaction for request-retry integration tests with a scripted adapter. */
import type { Context } from '@deepseek-ai/cordis'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

/**
 * Mount automatic compaction with one overflow retry and no quoted history.
 * @param ctx - agent loop context with the Session and LLM services.
 * @returns after both services activate.
 */
export async function mountRetryCompaction(ctx: Context): Promise<void> {
  await ctx.plugin(TokenMeter)
  await ctx.plugin(BasicCompaction, {
    headroomTokens: 0, thresholdRatio: 0.95, quoteTokens: 0, maxTokens: 64, maxOverflowRetries: 1,
  })
}
