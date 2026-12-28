/** Per-message step and monotonic timer accounting. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MessageBudget } from '../src/message-budget.ts'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SubagentMessageLimits } from '../src/types.ts'

/** Deliver one parent message and let a turn claim it. */
function nextMessage(b: MessageBudget): void {
  const id = brandString<MessageId>('parent-assignment')
  b.admitted(id)
  b.claimed(id)
}

/** A budget whose inbox still holds every message except those in `gone`. */
function budget(limits: SubagentMessageLimits, gone: ReadonlySet<string> = new Set()) {
  const exceeded = vi.fn<(diagnostic: string) => void>()
  return { budget: new MessageBudget(limits, exceeded, id => !gone.has(id)), exceeded }
}

describe('MessageBudget', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  describe('maxSteps', () => {
    it('admits the configured number of steps and refuses the next one', () => {
      const { budget: b, exceeded } = budget({ maxSteps: 2 })
      b.running()
      expect([b.stepEntered(), b.stepEntered()]).toEqual([true, true])
      expect(exceeded).not.toHaveBeenCalled()
      expect(b.stepEntered()).toBe(false)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped after its limit of 2 model steps')
      // Inert once spent: no further admissions and no second report.
      expect(b.stepEntered()).toBe(false)
      expect(exceeded).toHaveBeenCalledOnce()
    })

    it('restarts only when a turn claims the parent message, not when it is queued', () => {
      const { budget: b, exceeded } = budget({ maxSteps: 2 })
      b.running()
      b.stepEntered()
      // Queued behind the work still running for the first message.
      b.admitted(brandString<MessageId>('queued'))
      b.stepEntered()
      expect(b.stepEntered()).toBe(false)
      expect(exceeded).toHaveBeenCalledOnce()
    })

    it('does not restart for a claimed message the parent did not send', () => {
      const { budget: b } = budget({ maxSteps: 1 })
      b.running()
      b.stepEntered()
      // e.g. an owned grandchild's settlement notice waking the child.
      b.claimed(brandString<MessageId>('grandchild-notice'))
      expect(b.stepEntered()).toBe(false)
    })

    it('rolls back a rejected delivery immediately, including its eligibility for renewal', () => {
      const { budget: b, exceeded } = budget({ maxSteps: 1 })
      const id = brandString<MessageId>('failed')
      b.running()
      b.stepEntered()
      b.admitted(id)
      b.rejected(id)
      expect(b['parentMessages'].size).toBe(0)
      b.claimed(id)
      expect(b.stepEntered()).toBe(false)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped after its limit of 1 model step')
    })

    it('restarts the count for each parent message', () => {
      const { budget: b, exceeded } = budget({ maxSteps: 2 })
      b.running()
      b.stepEntered()
      b.stepEntered()
      nextMessage(b)
      expect([b.stepEntered(), b.stepEntered()]).toEqual([true, true])
      expect(exceeded).not.toHaveBeenCalled()
    })
  })

  describe('deadlineMs', () => {
    it('stops a child that keeps running past its deadline', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.running()
      vi.advanceTimersByTime(99)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped at its 100ms deadline')
    })

    it('counts only running time across idle gaps', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.running()
      vi.advanceTimersByTime(60)
      b.idle()
      // Waiting on owned children or a parked inbox spends nothing.
      vi.advanceTimersByTime(10_000)
      expect(exceeded).not.toHaveBeenCalled()
      b.running()
      vi.advanceTimersByTime(39)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped at its 100ms deadline')
    })

    it('gives each parent message the full deadline again', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.running()
      vi.advanceTimersByTime(90)
      nextMessage(b)
      vi.advanceTimersByTime(99)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledOnce()
    })

    it('gives a message delivered while idle the full deadline when the child next runs', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.running()
      vi.advanceTimersByTime(90)
      b.idle()
      nextMessage(b)
      b.running()
      vi.advanceTimersByTime(99)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledOnce()
    })
  })

  describe('stallMs', () => {
    it('stops a running child that starts no new step', () => {
      const { budget: b, exceeded } = budget({ stallMs: 50 })
      b.running()
      vi.advanceTimersByTime(50)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped: no new model step started for 50ms')
    })

    it('lets a slow child run on while it keeps starting steps', () => {
      const { budget: b, exceeded } = budget({ stallMs: 50 })
      b.running()
      for (let step = 0; step < 10; step += 1) {
        vi.advanceTimersByTime(40)
        b.stepProposed()
      }
      // 400ms in total, never 50ms without a new step.
      expect(exceeded).not.toHaveBeenCalled()
    })

    it('never stalls an idle child', () => {
      const { budget: b, exceeded } = budget({ stallMs: 50 })
      b.running()
      vi.advanceTimersByTime(40)
      b.idle()
      vi.advanceTimersByTime(1_800_000)
      expect(exceeded).not.toHaveBeenCalled()
      // Running again opens a fresh window rather than resuming the old one.
      b.running()
      vi.advanceTimersByTime(49)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledOnce()
    })
  })

  it.each(['proposal', 'entry', 'claim', 'idle'] as const)(
    'checks the earliest overdue limit at %s before the timer runs',
    (boundary) => {
      for (const limits of [{ deadlineMs: 5, stallMs: 10 }, { deadlineMs: 10, stallMs: 5 }]) {
        const { budget: b, exceeded } = budget(limits)
        b.running()
        const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 15)
        try {
          if (boundary === 'proposal') b.stepProposed()
          if (boundary === 'entry') expect(b.stepEntered()).toBe(false)
          if (boundary === 'claim') nextMessage(b)
          if (boundary === 'idle') b.idle()
          expect(exceeded).toHaveBeenCalledExactlyOnceWith(limits.deadlineMs === 5
            ? 'child stopped at its 5ms deadline'
            : 'child stopped: no new model step started for 5ms')
          expect(b.stepEntered()).toBe(false)
          expect(vi.getTimerCount()).toBe(0)
        } finally {
          now.mockRestore()
        }
      }
    },
  )

  describe('cancellation', () => {
    it('fires no limit while a cancellation unwinds, then resumes once the child is idle', () => {
      const { budget: b, exceeded } = budget({ maxSteps: 1, deadlineMs: 100, stallMs: 100 })
      b.running()
      vi.advanceTimersByTime(50)
      b.cancelled()
      // The aborted work may outlive every limit, and steps it still enters are not counted.
      vi.advanceTimersByTime(10_000)
      b.running()
      expect([b.stepEntered(), b.stepEntered()]).toEqual([true, true])
      expect(exceeded).not.toHaveBeenCalled()
      b.idle()
      // The deadline resumes from the 50ms spent before the cancellation.
      b.running()
      vi.advanceTimersByTime(49)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped at its 100ms deadline')
    })

    it.each(['deadlineMs', 'stallMs'] as const)('resumes %s on a live turn without renewing the assignment', (limit) => {
      const { budget: b, exceeded } = budget({ [limit]: 100 })
      b.running()
      vi.advanceTimersByTime(40)
      b.cancelled()
      vi.advanceTimersByTime(1_000)
      b.turnStarted()
      vi.advanceTimersByTime(limit === 'deadlineMs' ? 59 : 99)
      expect(exceeded).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exceeded).toHaveBeenCalledOnce()
    })

    it('ignores a cancellation that reaches an idle child', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.cancelled()
      b.idle()
      b.running()
      vi.advanceTimersByTime(100)
      expect(exceeded).toHaveBeenCalledOnce()
    })
  })

  describe('queued parent messages', () => {
    it('counts accepted parent messages no turn claimed yet in the diagnostic', () => {
      const one = budget({ maxSteps: 1 })
      one.budget.running()
      one.budget.admitted(brandString<MessageId>('queued-1'))
      one.budget.stepEntered()
      one.budget.stepEntered()
      expect(one.exceeded).toHaveBeenCalledExactlyOnceWith(
        'child stopped after its limit of 1 model step; 1 queued message was discarded unread',
      )

      const two = budget({ stallMs: 10 })
      two.budget.running()
      two.budget.admitted(brandString<MessageId>('queued-1'))
      two.budget.admitted(brandString<MessageId>('queued-2'))
      vi.advanceTimersByTime(10)
      expect(two.exceeded).toHaveBeenCalledExactlyOnceWith(
        'child stopped: no new model step started for 10ms; 2 queued messages were discarded unread',
      )
    })

    it('counts only messages still pending in the inbox', () => {
      // `withdrawn` left the inbox; `rejected` was recorded but its delivery threw.
      const { budget: b, exceeded } = budget({ maxSteps: 1 }, new Set(['withdrawn', 'rejected']))
      b.running()
      b.admitted(brandString<MessageId>('withdrawn'))
      b.admitted(brandString<MessageId>('rejected'))
      b.admitted(brandString<MessageId>('queued'))
      b.stepEntered()
      b.stepEntered()
      expect(exceeded).toHaveBeenCalledExactlyOnceWith(
        'child stopped after its limit of 1 model step; 1 queued message was discarded unread',
      )
    })

    it('restarts the budget for a parent message claimed while the child is idle', () => {
      const { budget: b, exceeded } = budget({ deadlineMs: 100 })
      b.running()
      vi.advanceTimersByTime(90)
      b.idle()
      b.admitted(brandString<MessageId>('next'))
      b.claimed(brandString<MessageId>('next'))
      b.running()
      vi.advanceTimersByTime(99)
      expect(exceeded).not.toHaveBeenCalled()
    })
  })

  it('opens no stall window for a step proposed while idle', () => {
    const { budget: b, exceeded } = budget({ stallMs: 10 })
    b.stepProposed()
    vi.advanceTimersByTime(100)
    expect(exceeded).not.toHaveBeenCalled()
  })

  it('renews all limits once when a batch claims multiple eligible messages', () => {
    const { budget: b, exceeded } = budget({ maxSteps: 40, deadlineMs: 240_000, stallMs: 120_000 })
    b.running()
    for (let i = 0; i < 40; i += 1) expect(b.stepEntered()).toBe(true)
    vi.advanceTimersByTime(119_999)
    b.stepProposed()
    vi.advanceTimersByTime(119_999)
    const ids = [brandString<MessageId>('a'), brandString<MessageId>('b')]
    for (const id of ids) b.admitted(id)
    for (const id of ids) b.claimed(id)
    vi.advanceTimersByTime(119_999)
    b.stepProposed()
    vi.advanceTimersByTime(119_999)
    expect(exceeded).not.toHaveBeenCalled()
    for (let i = 0; i < 40; i += 1) expect(b.stepEntered()).toBe(true)
    expect(b.stepEntered()).toBe(false)
    expect(exceeded).toHaveBeenCalledExactlyOnceWith('child stopped after its limit of 40 model steps')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports only the first limit reached', () => {
    const { budget: b, exceeded } = budget({ deadlineMs: 30, stallMs: 30 })
    b.running()
    vi.advanceTimersByTime(1_000)
    expect(exceeded).toHaveBeenCalledOnce()
  })

  it('is inert after stop', () => {
    const { budget: b, exceeded } = budget({ maxSteps: 1, deadlineMs: 30, stallMs: 30 })
    b.running()
    b.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(1_000)
    b.admitted(brandString<MessageId>('late'))
    nextMessage(b)
    b.running()
    vi.advanceTimersByTime(1_000)
    expect(b.stepEntered()).toBe(false)
    expect(exceeded).not.toHaveBeenCalled()
  })
})
