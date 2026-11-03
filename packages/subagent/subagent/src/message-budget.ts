/**
 * Per-message execution limits for one local child Activation.
 * @module @deepseek-ai/dsh-subagent/message-budget
 */

import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SubagentMessageLimits } from './types.ts'

/**
 * One local activation's limits. Only a claimed host or direct-parent message
 * renews them. Idle time and the unwind of a cancelled turn spend no time.
 * The first limit to fire reports once, before teardown can clear the inbox.
 */
export class MessageBudget {
  private steps = 0
  private spentMs = 0
  private runningSince: number | undefined
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined
  private stallTimer: ReturnType<typeof setTimeout> | undefined
  private done = false
  private suspended = false
  private readonly parentMessages = new Set<MessageId>()

  /**
   * @param limits - the provider's configured limits.
   * @param onExceeded - called once with the diagnostic of the first limit reached.
   * @param isPending - whether a message is still waiting in the child's inbox.
   */
  constructor(
    private readonly limits: SubagentMessageLimits,
    private readonly onExceeded: (diagnostic: string) => void,
    private readonly isPending: (messageId: MessageId) => boolean,
  ) {}

  /**
   * Track an eligible message before delivery, which can claim it synchronously.
   * @param messageId - the provisional inbox id.
   */
  admitted(messageId: MessageId): void {
    if (!this.done) this.parentMessages.add(messageId)
  }

  /**
   * Undo admission when the inbox rejects a delivery.
   * @param messageId - the undelivered parent message.
   */
  rejected(messageId: MessageId): void {
    this.parentMessages.delete(messageId)
  }

  /**
   * Restart all limits for a claimed assignment.
   * @param messageId - the claimed message.
   */
  claimed(messageId: MessageId): void {
    if (!this.parentMessages.delete(messageId)) return
    this.steps = 0
    this.spentMs = 0
    if (this.runningSince === undefined) return
    this.runningSince = performance.now()
    this.armDeadline()
    this.armStall()
  }

  /** Resume the deadline and open a fresh stall window. */
  running(): void {
    if (this.done || this.suspended || this.runningSince !== undefined) return
    this.runningSince = performance.now()
    this.armDeadline()
    this.armStall()
  }

  /** Bank elapsed running time and end any cancellation suspension. */
  idle(): void {
    this.pause()
    this.suspended = false
  }

  /** Suspend all limits while the cancelled turn unwinds. */
  cancelled(): void {
    this.pause()
    this.suspended = true
  }

  /** Refresh the stall window on each step proposal, even if later rejected. */
  stepProposed(): void {
    if (this.runningSince !== undefined) this.armStall()
  }

  /**
   * Charge an enter decision before the loop checks for empty input.
   * @returns whether the step may run without exceeding `maxSteps`.
   */
  stepEntered(): boolean {
    if (this.done) return false
    if (this.suspended) return true
    this.steps += 1
    const { maxSteps } = this.limits
    if (maxSteps === undefined || this.steps <= maxSteps) return true
    const unit = maxSteps === 1 ? 'step' : 'steps'
    this.exceed(`child stopped after its limit of ${maxSteps} model ${unit}`)
    return false
  }

  /** Disarm permanently when the owning activation closes. */
  stop(): void {
    this.done = true
    this.runningSince = undefined
    this.parentMessages.clear()
    this.clearTimers()
  }

  private pause(): void {
    if (this.runningSince === undefined) return
    this.spentMs += performance.now() - this.runningSince
    this.runningSince = undefined
    this.clearTimers()
  }

  private armDeadline(): void {
    const { deadlineMs } = this.limits
    if (deadlineMs === undefined) return
    clearTimeout(this.deadlineTimer)
    this.deadlineTimer = setTimeout(() => {
      this.exceed(`child stopped at its ${deadlineMs}ms deadline`)
    }, Math.max(0, deadlineMs - this.spentMs))
  }

  private armStall(): void {
    const { stallMs } = this.limits
    if (stallMs === undefined) return
    clearTimeout(this.stallTimer)
    this.stallTimer = setTimeout(() => {
      this.exceed(`child stopped: no new model step started for ${stallMs}ms`)
    }, stallMs)
  }

  private clearTimers(): void {
    clearTimeout(this.deadlineTimer)
    clearTimeout(this.stallTimer)
    this.deadlineTimer = undefined
    this.stallTimer = undefined
  }

  private exceed(limit: string): void {
    // A replacement can discard and reinsert the same id. Count it only if
    // it is still queued when the limit wins.
    const unread = [...this.parentMessages].filter(this.isPending).length
    this.stop()
    const verb = unread === 1 ? 'message was' : 'messages were'
    const detail = unread === 0 ? '' : `; ${unread} queued ${verb} discarded unread`
    this.onExceeded(limit + detail)
  }
}
