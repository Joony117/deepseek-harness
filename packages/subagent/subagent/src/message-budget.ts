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
  private deadlineAt = Infinity
  private stallAt = Infinity
  private timer: ReturnType<typeof setTimeout> | undefined
  private done = false
  private suspended = false
  private readonly parentMessages = new Set<MessageId>()
  private readonly discardedIds = new Set<MessageId>()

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
   * An edit or re-steer may synchronously put the same id back in either queue.
   * @param messageId - the removed inbox entry.
   */
  discarded(messageId: MessageId): void {
    if (!this.parentMessages.has(messageId)) return
    const scheduled = this.discardedIds.size > 0
    this.discardedIds.add(messageId)
    if (scheduled) return
    queueMicrotask(() => {
      for (const id of this.discardedIds) {
        if (this.parentMessages.has(id) && !this.isPending(id)) this.parentMessages.delete(id)
      }
      this.discardedIds.clear()
    })
  }

  /**
   * Restart all limits for a claimed assignment.
   * @param messageId - the claimed message.
   */
  claimed(messageId: MessageId): void {
    const now = performance.now()
    const renew = this.parentMessages.delete(messageId)
    if (this.expired(now) || !renew) return
    this.steps = 0
    this.spentMs = 0
    if (this.runningSince === undefined) return
    this.resume(now)
  }

  /** Resume the deadline and open a fresh stall window. */
  running(): void {
    if (this.done || this.suspended || this.runningSince !== undefined) return
    this.resume(performance.now())
  }

  /** A new live turn can follow cancellation without an idle status change. */
  turnStarted(): void {
    if (!this.suspended) return
    this.suspended = false
    this.running()
  }

  /** Bank elapsed running time and end any cancellation suspension. */
  idle(): void {
    const now = performance.now()
    if (this.expired(now)) return
    this.pause(now)
    this.suspended = false
  }

  /** Suspend all limits while the cancelled turn unwinds. */
  cancelled(): void {
    this.pause(performance.now())
    this.suspended = true
  }

  /** Refresh the stall window on each step proposal, even if later rejected. */
  stepProposed(): void {
    if (this.runningSince === undefined) return
    const now = performance.now()
    if (this.expired(now) || this.limits.stallMs === undefined) return
    this.stallAt = now + this.limits.stallMs
    this.schedule()
  }

  /**
   * Charge an enter decision before the loop checks for empty input.
   * @returns whether the step may run without exceeding `maxSteps`.
   */
  stepEntered(): boolean {
    if (this.done || this.expired(performance.now())) return false
    if (this.suspended) return true
    const { maxSteps } = this.limits
    if (maxSteps === undefined || this.steps < maxSteps) {
      this.steps += 1
      return true
    }
    const unit = maxSteps === 1 ? 'step' : 'steps'
    this.exceed(`child stopped after its limit of ${maxSteps} model ${unit}`)
    return false
  }

  /** Disarm permanently when the owning activation closes. */
  stop(): void {
    this.done = true
    this.runningSince = undefined
    this.parentMessages.clear()
    this.discardedIds.clear()
    this.clearTimer()
  }

  private pause(now: number): void {
    if (this.runningSince === undefined) return
    this.spentMs += now - this.runningSince
    this.runningSince = undefined
    this.clearTimer()
  }

  private resume(now: number): void {
    this.runningSince = now
    this.deadlineAt = now + (this.limits.deadlineMs ?? Infinity) - this.spentMs
    this.stallAt = now + (this.limits.stallMs ?? Infinity)
    this.schedule()
  }

  /** Synchronous work can pass both limits before either timer gets a turn. */
  private expired(now: number): boolean {
    if (this.runningSince === undefined || now < Math.min(this.deadlineAt, this.stallAt)) return false
    if (this.deadlineAt <= this.stallAt) this.exceed(`child stopped at its ${this.limits.deadlineMs}ms deadline`)
    else this.exceed(`child stopped: no new model step started for ${this.limits.stallMs}ms`)
    return true
  }

  private schedule(): void {
    this.clearTimer()
    const due = Math.min(this.deadlineAt, this.stallAt)
    if (due === Infinity) return
    this.timer = setTimeout(() => {
      if (this.runningSince !== undefined && !this.expired(performance.now())) this.schedule()
    }, Math.max(0, Math.ceil(due - performance.now())))
  }

  private clearTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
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
