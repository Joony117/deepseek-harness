// @vitest-environment jsdom
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { describe, expect, it, vi } from 'vitest'
import {
  SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { apply, inject, type UiConversation, type ViewTab } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  ConversationNodeDefinitionInput, ConversationViewDefinition, ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'

type ProbeSnapshot = readonly ConversationViewNode[]

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    /** Sidebar probe target of the subscriber-gated deactivation tests. */
    'probe-sidebar': ProbeSnapshot
    /** Inspector probe target of the subscriber-gated deactivation tests. */
    'probe-trajectory': ProbeSnapshot
  }
}

usePinnedBrowserLanguages('zh-CN')

const SID = 'session-1' as SessionId

async function bench(options: { declareConversation?: boolean } = {}) {
  const runtime = await SlotTestRuntime.create()
  const developerTools = createSnapshotStore(true)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: unknown, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
    }),
    openSession: vi.fn(),
  } as never)
  runtime.ctx.provide('configForms', { developerTools: { enabled: developerTools }, get: () => stubConfigForm().scope } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus })
  if (options.declareConversation !== false) {
    await runtime.root.declare({
      'main': { kind: 'keyed', scope: 'root' },
      'settings.general.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
  }
  const feature = await runtime.mount({ inject: [...inject], apply })
  if (options.declareConversation !== false) runtime.renderRoot()
  return { runtime, feature, developerTools }
}

function entry(
  runtime: SlotTestRuntime,
  key: 'main.conversation' | 'conversation.session' | 'conversation.session.header',
) {
  return runtime.slots.entries(key)[0] as { store?: unknown } | undefined
}

function probeEvent(target: string): ConversationNodeDefinitionInput {
  const kind = `probe-${target}`
  return {
    kind,
    target,
    match: (event) => {
      const type = event.type as string
      return type === 'probe/start'
        ? { id: 'probe', role: 'start' }
        : type === 'probe/update' ? { id: 'probe', role: 'update' } : null
    },
    start: () => ({ count: 1 }),
    update: context => ({ count: (context.state as { count: number }).count + 1 }),
    buildViewNode: context => ({
      key: context.key,
      kind,
      id: 'probe',
      target,
      data: context.state,
    }),
  }
}

function probeView(target: string): ConversationViewDefinition<ConversationViewNode, ProbeSnapshot> {
  return {
    target,
    create: () => {
      let nodes: ConversationViewNode[] = []
      return {
        empty: [],
        replace: ({ nodes: next }) => (nodes = [...next]),
        apply: ({ upserts }) => {
          const keys = new Set(upserts.map(node => node.key))
          nodes = [...nodes.filter(node => !keys.has(node.key)), ...upserts]
          return nodes
        },
      }
    },
  }
}

function probeEntry(seq: number, type: string): SessionLiveEventEntry {
  return { type: 'event', event: { seq: SessionSeq(seq), time: seq, type, data: {} } as SessionEvent }
}

describe('target-neutral Conversation apply wiring', () => {
  it('hands every Session header the same in-memory View pins without restoring saved choices', async () => {
    localStorage.setItem('dsh.slot.manual-order.conversation.view.v1', JSON.stringify({ unpinned: ['trajectory'] }))
    try {
      const b = await bench()
      const header = b.runtime.slots.entries('conversation.session.header')[0]!
      type PinHooks = {
        hooks: { entryPins: ObservableSnapshot<readonly string[]>; entryActions: ObservableSnapshot<boolean> }
        setPinned: (id: string, pinned: boolean) => void
      }
      const inject = header.inject as (sessionId: SessionId) => PinHooks
      const injected = inject(SID)
      const first = injected.hooks.entryPins
      expect(first.getSnapshot()).toEqual([])
      expect(inject('session-2' as SessionId).hooks.entryPins).toBe(first)
      injected.setPinned('timeline', false)
      expect(first.getSnapshot()).toEqual(['timeline'])
      const actions = injected.hooks.entryActions
      const changed = vi.fn()
      actions.subscribe(changed)
      expect(actions.getSnapshot()).toBe(false)
      b.runtime.slots.register({ name: 'conversation.session.header.views.actions', id: 'probe' }, (() => null) as never)
      expect(actions.getSnapshot()).toBe(true)
      await vi.waitFor(() => { expect(changed).toHaveBeenCalled() })
      await b.runtime.dispose()
    } finally {
      localStorage.clear()
    }
  })

  it('hides only the Trajectory View while developer tools are disabled and restores it when enabled', async () => {
    const b = await bench()
    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const source = (header.inject!() as { hooks: { conversationViews: ObservableSnapshot<readonly ViewTab[]> } }).hooks.conversationViews
    for (const id of ['chat', 'trajectory', 'probe']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await vi.waitFor(() => { expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'trajectory', 'probe']) })
    b.developerTools.set(false)
    expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'probe'])
    b.developerTools.set(true)
    expect(source.getSnapshot().map(tab => tab.id)).toEqual(['chat', 'trajectory', 'probe'])
    await b.runtime.dispose()
  })
  it('waits for the layout-owned conversation declaration before registering its subtree', async () => {
    const b = await bench({ declareConversation: false })
    expect(b.runtime.slots.entries('main')).toHaveLength(0)
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(0)

    await b.runtime.root.declare({
      'main': { kind: 'keyed', scope: 'root' },
      'settings.general.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
    b.runtime.renderRoot()
    expect(b.runtime.slots.entries('main').map(row => row.options.key)).toEqual(['conversation'])
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(1)
    expect(b.runtime.slots.spec('main.conversation'))
      .toEqual({ kind: 'single', scope: 'session-maybe' })
    expect(b.runtime.factoryOf('conversation.content').slots)
      .toMatchObject({ views: { scope: 'session' } })
    expect(b.runtime.slots.entries('conversation.session')).toHaveLength(1)
    expect(b.runtime.slots.entries('conversation.session.header')).toHaveLength(1)
    expect(b.runtime.slots.spec('conversation.header')).toEqual({ kind: 'single', scope: 'session-maybe' })
    expect(b.runtime.slots.spec('conversation.header.leading')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.runtime.slots.entries('conversation.composer.bar')).toHaveLength(1)
    await b.runtime.dispose()
  })

  it('provides both action and assembly services without installing Chat', async () => {
    const b = await bench()
    expect(b.runtime.ctx.get('conversation')).toBeDefined()
    expect(b.runtime.ctx.get('uiConversation')).toBeDefined()
    expect(b.runtime.slots.entries('conversation.view')).toHaveLength(0)
    await b.runtime.dispose()
  })

  it('deactivates the previously selected View target when the selection changes', async () => {
    const b = await bench()
    for (const id of ['chat', 'trajectory']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    const conversation = (b.runtime.ctx.get('uiConversation') as UiConversation).binding(reference.binding)
    const activate = vi.spyOn(conversation, 'activate')
    const deactivate = vi.spyOn(conversation, 'deactivate')
    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const injected = (header.inject as (
      sessionId: SessionId,
      actions: unknown,
    ) => { selectView: (view: string) => void })!(SID, { setView: vi.fn(), openView: vi.fn() })
    injected.selectView('chat')
    expect(deactivate).not.toHaveBeenCalled()
    injected.selectView('trajectory')
    expect(deactivate).toHaveBeenCalledOnce()
    expect(deactivate).toHaveBeenCalledWith('chat')
    expect(activate).toHaveBeenLastCalledWith('trajectory')
    injected.selectView('chat')
    expect(deactivate).toHaveBeenCalledTimes(2)
    expect(deactivate).toHaveBeenLastCalledWith('trajectory')
    expect(activate).toHaveBeenLastCalledWith('chat')
    injected.selectView('chat')
    expect(deactivate).toHaveBeenCalledTimes(2)
    await b.runtime.dispose()
  })

  it('keeps a mounted subscriber rebuilding on the previous target when another View opens', async () => {
    const b = await bench()
    for (const id of ['probe-sidebar', 'probe-trajectory']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    const ui = b.runtime.ctx.get('uiConversation') as UiConversation
    ui.views.register(probeView('probe-sidebar'))
    ui.events.register(probeEvent('probe-sidebar'))
    await Promise.resolve()
    const conversation = ui.binding(reference.binding)
    const events = reference.binding.eventSource as MutableSessionEventSource
    const source = conversation.target('probe-sidebar')
    const seen: (ProbeSnapshot | undefined)[] = []
    source.subscribe(() => { seen.push(source.getSnapshot()) })
    events.append(probeEntry(1, 'probe/start'))
    expect(seen.map(snapshot => snapshot?.[0]?.data)).toEqual([undefined, { count: 1 }])

    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const selectView = (header.inject as (
      sessionId: SessionId,
      actions: unknown,
    ) => { selectView: (view: string) => void })!(SID, { setView: vi.fn(), openView: vi.fn() }).selectView
    const session = b.runtime.slots.entries('conversation.session')[0]!
    const openView = (session.inject as (
      sessionId: SessionId,
      actions: unknown,
    ) => { openView: (view: string, focus: string) => void })!(SID, { openView: vi.fn() }).openView
    selectView('probe-sidebar')
    openView('probe-trajectory', 'call-1')
    events.append(probeEntry(2, 'probe/update'))
    events.append(probeEntry(3, 'probe/update'))
    expect(seen.map(snapshot => snapshot?.[0]?.data)).toEqual([
      undefined, { count: 1 }, { count: 2 }, { count: 3 },
    ])
    await b.runtime.dispose()
  })

  it('keeps a mounted subscriber snapshot defined across a late Definition registration', async () => {
    const b = await bench()
    for (const id of ['probe-sidebar', 'probe-trajectory']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    const ui = b.runtime.ctx.get('uiConversation') as UiConversation
    ui.views.register(probeView('probe-sidebar'))
    ui.events.register(probeEvent('probe-sidebar'))
    await Promise.resolve()
    const conversation = ui.binding(reference.binding)
    const events = reference.binding.eventSource as MutableSessionEventSource
    const source = conversation.target('probe-sidebar')
    source.subscribe(() => {})
    events.append(probeEntry(1, 'probe/start'))
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })

    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const selectView = (header.inject as (
      sessionId: SessionId,
      actions: unknown,
    ) => { selectView: (view: string) => void })!(SID, { setView: vi.fn(), openView: vi.fn() }).selectView
    selectView('probe-sidebar')
    selectView('probe-trajectory')
    // A late plugin registers its own Definitions while the inspector View is selected.
    ui.views.register(probeView('probe-trajectory'))
    ui.events.register(probeEvent('probe-trajectory'))
    await Promise.resolve()
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })
    await b.runtime.dispose()
  })

  it('pauses an unsubscribed target while another View is selected and catches it up on reselection', async () => {
    const b = await bench()
    for (const id of ['probe-sidebar', 'probe-trajectory']) {
      b.runtime.slots.register({ name: 'conversation.view', id, label: id }, (() => null) as never)
    }
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    const ui = b.runtime.ctx.get('uiConversation') as UiConversation
    ui.views.register(probeView('probe-trajectory'))
    ui.events.register(probeEvent('probe-trajectory'))
    await Promise.resolve()
    const conversation = ui.binding(reference.binding)
    const events = reference.binding.eventSource as MutableSessionEventSource
    const source = conversation.target('probe-trajectory')
    const header = b.runtime.slots.entries('conversation.session.header')[0]!
    const selectView = (header.inject as (
      sessionId: SessionId,
      actions: unknown,
    ) => { selectView: (view: string) => void })!(SID, { setView: vi.fn(), openView: vi.fn() }).selectView
    selectView('probe-trajectory')
    events.append(probeEntry(1, 'probe/start'))
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })
    selectView('probe-sidebar')
    events.append(probeEntry(2, 'probe/update'))
    events.append(probeEntry(3, 'probe/update'))
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })
    selectView('probe-trajectory')
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 3 })
    await b.runtime.dispose()
  })

  it('deactivates a target when its last subscriber leaves and reactivates it on the next subscription', async () => {
    const b = await bench()
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    const ui = b.runtime.ctx.get('uiConversation') as UiConversation
    ui.views.register(probeView('probe-sidebar'))
    ui.events.register(probeEvent('probe-sidebar'))
    await Promise.resolve()
    const conversation = ui.binding(reference.binding)
    const events = reference.binding.eventSource as MutableSessionEventSource
    const source = conversation.target('probe-sidebar')
    const first = source.subscribe(() => {})
    const second = source.subscribe(() => {})
    first()
    first()
    events.append(probeEntry(1, 'probe/start'))
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })
    second()
    events.append(probeEntry(2, 'probe/update'))
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 1 })
    const third = source.subscribe(() => {})
    expect(source.getSnapshot()?.[0]?.data).toEqual({ count: 2 })
    third()
    await b.runtime.dispose()
  })

  it('owns shell slots and shares only the Conversation store', async () => {
    const b = await bench()
    const session = entry(b.runtime, 'conversation.session')
    const header = entry(b.runtime, 'conversation.session.header')
    expect(entry(b.runtime, 'main.conversation')?.store).toBeUndefined()
    expect(b.runtime.factoryOf('conversation.content').store).toBeUndefined()
    expect(session?.store).toBeDefined()
    expect(header?.store).toBe(session?.store)
    expect(b.runtime.slots.spec('conversation.composer'))
      .toEqual({ kind: 'chain', scope: 'session' })
    expect(b.runtime.slots.entries('settings.general.item').map(row => row.options.id))
      .toEqual(['composer-enter'])
    await b.runtime.dispose()
  })

  it('binds a cached locale-aware View roster only to its shell entries', async () => {
    const b = await bench()
    await b.runtime.sessions.add({ id: SID })
    using reference = b.runtime.sessions.retain(SID)
    expect(b.runtime.ctx.uiSession.adapter.bindingSource(reference).getSnapshot().hooks.conversationViews).toBeUndefined()
    const header = b.runtime.slots.entries('conversation.session.header')[0]
    const source = (header?.inject?.() as {
      hooks: { conversationViews: ObservableSnapshot<readonly ViewTab[]> }
    } | undefined)?.hooks.conversationViews
    expect(source).toBeDefined()
    expect(source?.getSnapshot()).toBe(source?.getSnapshot())

    const disposeView = b.runtime.slots.register({
      name: 'conversation.view',
      id: 'probe',
      label: () => b.runtime.ctx.locale.getSnapshot().active,
    }, (() => null) as never)
    await vi.waitFor(() => {
      expect(source?.getSnapshot()).toEqual([{ id: 'probe', label: 'zh' }])
    })
    const chinese = source?.getSnapshot()

    b.runtime.ctx.locale.setLocale('en')
    expect(source?.getSnapshot()).toEqual([{ id: 'probe', label: 'en' }])
    expect(source?.getSnapshot()).not.toBe(chinese)

    disposeView()
    await vi.waitFor(() => { expect(source?.getSnapshot()).toEqual([]) })
    await b.runtime.dispose()
  })

  it('removes services, entries, and declarations with the plugin fiber', async () => {
    const b = await bench()
    await b.feature.dispose()
    expect(b.runtime.ctx.get('conversation')).toBeUndefined()
    expect(b.runtime.ctx.get('uiConversation')).toBeUndefined()
    expect(b.runtime.slots.entries('main')).toHaveLength(0)
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(0)
    expect(b.runtime.slots.spec('main.conversation')).toBeUndefined()
    expect(b.runtime.slots.spec('conversation.view')).toBeUndefined()
    await b.runtime.dispose()
  })
})
