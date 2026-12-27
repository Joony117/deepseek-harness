// @vitest-environment jsdom
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { createConversationStore } from '../src/client/stores.ts'
import {
  apply, inject, type ConversationInjected, type ConversationNodeDefinition,
  type ConversationSessionHeaderInjected, type ConversationSessionInjected, type ConversationShellInjected,
  type ConversationViewDefinition, type ConversationViewNode, type ViewTab,
} from '@deepseek-ai/dsh-client-ui-conversation/client'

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
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  if (options.declareConversation !== false) {
    await runtime.root.declare({
      'main': { kind: 'keyed', scope: 'root' },
      'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
  }
  const feature = await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  if (options.declareConversation !== false) runtime.renderRoot()
  return { runtime, feature, developerTools }
}

function entry(
  runtime: SlotTestRuntime,
  key: 'main.conversation' | 'conversation.session' | 'conversation.session.header',
) {
  return runtime.slots.entries(key)[0] as { store?: unknown } | undefined
}

type ProbeSnapshot = readonly ConversationViewNode[]

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    /** Nodes observed by the mounted sidebar fixture. */
    'probe-sidebar': ProbeSnapshot
    /** Nodes in a separately selected View. */
    'probe-trajectory': ProbeSnapshot
  }
}

function probeView(target: string): ConversationViewDefinition<ConversationViewNode, ProbeSnapshot> {
  return {
    target,
    isActive: snapshot => snapshot.length > 0,
    create: () => ({
      empty: [],
      replace: ({ nodes }) => nodes,
      apply: ({ upserts }) => upserts,
    }),
  }
}

const sidebarEvents: ConversationNodeDefinition<number> = {
  kind: 'sidebar-count',
  target: 'probe-sidebar',
  match: (event) => {
    if (event.type === 'turn/start') return { id: 'progress', role: 'start' }
    if (event.type === 'step/start') return { id: 'progress', role: 'update' }
    return null
  },
  start: () => 1,
  update: context => context.state + 1,
  buildViewNode: context => ({
    key: context.key, kind: context.kind, id: context.id, target: 'probe-sidebar', data: context.state,
  }),
}

async function viewProbe() {
  const { runtime } = await bench()
  onTestFinished(() => runtime.dispose())
  const ui = runtime.ctx.uiConversation
  ui.views.register(probeView('probe-sidebar'))
  ui.events.register(sidebarEvents)
  const removeSidebar = runtime.slots.register({ name: 'conversation.view', id: 'probe-sidebar' }, () => null)
  const removeTrajectory = runtime.slots.register({ name: 'conversation.view', id: 'probe-trajectory' }, () => null)
  await runtime.sessions.add({ id: SID })
  const reference = runtime.sessions.retain(SID, { source: 'mainView', facets: { conversation: true } })
  onTestFinished(() => { reference.release() })
  const binding = ui.binding(await reference.ready)
  await runtime.flush()
  const store = createConversationStore().create(SID)
  onTestFinished(() => { store.clearPersisted() })
  const header = runtime.slots.entries('conversation.session.header')[0]!
  const body = runtime.slots.entries('conversation.session')[0]!
  const injectHeader = header.inject as (
    id: SessionId, actions: typeof store.actions,
  ) => Pick<ConversationSessionHeaderInjected, 'selectView'>
  const injectBody = body.inject as (
    id: SessionId, actions: typeof store.actions,
  ) => Pick<ConversationSessionInjected, 'openView'>
  const { selectView } = injectHeader(SID, store.actions)
  const { openView } = injectBody(SID, store.actions)
  const source = binding.target('probe-sidebar')
  const start = () => runtime.sessions.appendEvent(SID, {
    type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } },
  })
  const advance = (step: number) => runtime.sessions.appendEvent(SID, {
    type: 'event', event: { type: 'step/start', seq: SessionSeq(step + 1), time: step + 1, data: { turn: 1, step } },
  })
  return {
    runtime, ui, binding, reference, source, start, advance, store, selectView, openView,
    removeSidebar, removeTrajectory,
  }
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
      'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
    }, (_props: { renderSlot?: unknown }) => null)
    b.runtime.renderRoot()
    expect(b.runtime.slots.entries('main').map(row => row.options.key)).toEqual(['conversation'])
    expect(b.runtime.slots.entries('main.conversation')).toHaveLength(1)
    const shell = b.runtime.slots.spec('main.conversation') as { inject: ConversationShellInjected }
    expect(shell.inject.openWorkspace).toBeTypeOf('function')
    expect(shell).toEqual({ kind: 'single', scope: 'session-maybe', inject: shell.inject })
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

  it('pauses the previous selection on rapid switches and reactivates a reselected target', async () => {
    const { binding, selectView, source, start, advance } = await viewProbe()
    const activate = vi.spyOn(binding, 'activate')
    const deactivate = vi.spyOn(binding, 'deactivate')
    selectView('probe-sidebar')
    expect(deactivate).not.toHaveBeenCalled()
    selectView('probe-trajectory')
    selectView('probe-sidebar')
    expect(deactivate.mock.calls).toEqual([['probe-sidebar'], ['probe-trajectory']])
    await start()
    const release = source.subscribe(vi.fn())
    release()
    await advance(1)
    expect(source.getSnapshot()?.[0]?.data).toBe(1)
    activate.mockClear()
    deactivate.mockClear()
    selectView('probe-sidebar')
    expect(activate.mock.calls).toEqual([['probe-sidebar']])
    expect(deactivate).not.toHaveBeenCalled()
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
  })

  it('keeps the previous selection updating when the new View fails to activate', async () => {
    const { ui, runtime, binding, source, start, advance, store, selectView } = await viewProbe()
    const trajectory = probeView('probe-trajectory')
    const builder = trajectory.create()
    vi.spyOn(builder, 'replace').mockImplementationOnce(() => { throw new Error('replacement failed') })
    ui.views.register({ ...trajectory, create: () => builder })
    await runtime.flush()
    selectView('probe-sidebar')
    await start()
    expect(() => selectView('probe-trajectory')).toThrow('replacement failed')
    expect(store.getSnapshot().view).toBe('probe-sidebar')
    expect(binding.snapshot.getSnapshot().activeTargets).toEqual(new Set(['probe-sidebar']))
    await advance(1)
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
    selectView('probe-trajectory')
    expect(store.getSnapshot().view).toBe('probe-trajectory')
    await advance(2)
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
  })

  it('keeps the mounted sidebar current after a tool-call focus switches the selected View', async () => {
    const { ui, runtime, binding, source, start, advance, store, selectView, openView } = await viewProbe()
    ui.views.register({ ...probeView('probe-trajectory'), accepts: ['tool-call'] })
    await runtime.flush()
    selectView('probe-sidebar')
    const deactivate = vi.spyOn(binding, 'deactivate')
    const seen: unknown[] = []
    onTestFinished(source.subscribe(() => {
      const value = source.getSnapshot()?.[0]?.data
      if (value !== seen.at(-1)) seen.push(value)
    }))
    await start()
    openView('probe-trajectory', { kind: 'tool-call', callId: 'call-1' })
    expect(store.getSnapshot()).toMatchObject({
      view: 'probe-trajectory',
      viewRequest: { view: 'probe-trajectory', focus: { kind: 'tool-call', callId: 'call-1' } },
    })
    expect(deactivate).toHaveBeenCalledWith('probe-sidebar')
    await advance(1)
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
    await advance(2)
    expect(seen).toEqual([1, 2, 3])
  })

  it('rebuilds a mounted target and a late View definition from the retained window', async () => {
    const { ui, runtime, binding, source, start, advance, selectView } = await viewProbe()
    const destination = binding.target('probe-trajectory')
    selectView('probe-sidebar')
    onTestFinished(source.subscribe(vi.fn()))
    await start()
    selectView('probe-trajectory')
    expect(destination.getSnapshot()).toBeUndefined()
    ui.views.register(probeView('probe-trajectory'))
    await runtime.flush()
    expect(destination.getSnapshot()).toEqual([])
    expect(source.getSnapshot()?.[0]?.data).toBe(1)
    await advance(1)
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
  })

  it('pauses hidden work and restores the latest snapshot and activity on reselection', async () => {
    const { binding, source, start, advance, selectView } = await viewProbe()
    selectView('probe-sidebar')
    await start()
    expect(binding.snapshot.getSnapshot().activeTargets).toEqual(new Set(['probe-sidebar']))
    const before = source.getSnapshot()
    selectView('probe-trajectory')
    expect(binding.snapshot.getSnapshot().activeTargets.size).toBe(0)
    await advance(1)
    await advance(2)
    expect(source.getSnapshot()).toBe(before)
    selectView('probe-sidebar')
    expect(source.getSnapshot()?.[0]?.data).toBe(3)
    expect(binding.snapshot.getSnapshot().activeTargets).toEqual(new Set(['probe-sidebar']))
  })

  it('counts independent subscriptions and ignores repeated releases', async () => {
    const { binding, source, start, advance } = await viewProbe()
    const first = source.subscribe(vi.fn())
    const second = source.subscribe(vi.fn())
    first()
    first()
    binding.deactivate('probe-sidebar')
    await start()
    expect(source.getSnapshot()?.[0]?.data).toBe(1)
    second()
    second()
    await advance(1)
    expect(source.getSnapshot()?.[0]?.data).toBe(1)
    const third = source.subscribe(vi.fn())
    expect(source.getSnapshot()?.[0]?.data).toBe(2)
    third()
  })

  it('keeps selection ownership separate for a replacement binding with the same Session id', async () => {
    const { runtime, ui, binding, reference, store, selectView } = await viewProbe()
    selectView('probe-trajectory')
    store.clearPersisted()
    reference.release()
    using next = runtime.sessions.retain(SID, { source: 'mainView', facets: { conversation: true } })
    const replacement = ui.binding(await next.ready)
    expect(replacement).not.toBe(binding)
    const deactivate = vi.spyOn(replacement, 'deactivate')
    selectView('probe-sidebar')
    expect(deactivate).not.toHaveBeenCalled()
    selectView('probe-trajectory')
    expect(deactivate).toHaveBeenCalledWith('probe-sidebar')
  })

  it('leaves the last selection alone without a resolved View and switches to the Chat fallback when available', async () => {
    const { runtime, binding, selectView, removeSidebar, removeTrajectory } = await viewProbe()
    selectView('probe-sidebar')
    const activate = vi.spyOn(binding, 'activate')
    const deactivate = vi.spyOn(binding, 'deactivate')
    removeSidebar()
    removeTrajectory()
    await runtime.flush()
    selectView('missing')
    expect(activate).not.toHaveBeenCalled()
    expect(deactivate).not.toHaveBeenCalled()
    runtime.slots.register({ name: 'conversation.view', id: 'chat' }, () => null)
    await runtime.flush()
    selectView('missing')
    expect(deactivate).toHaveBeenCalledWith('probe-sidebar')
    expect(activate).toHaveBeenLastCalledWith('chat')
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
    expect(b.runtime.slots.entries('settings.general.group.interaction.item').map(row => row.options.id))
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

  it('declares the workspace control\'s mark list and tells the control whether a mark is registered', async () => {
    const b = await bench()
    expect(b.runtime.slots.spec('conversation.hero.workspace.mark')).toEqual({ kind: 'list', scope: 'session', inline: true })
    const injected = b.runtime.factoryOf('conversation.content').inject as (sessionId: SessionId | undefined) => Record<string, unknown>
    const source = (sessionId: SessionId | undefined) => (injected(sessionId).hooks as ConversationInjected['hooks']).workspaceMark
    // One source for every occurrence and Session: the hook the renderer binds is cached by source identity.
    const marked = source(SID)
    expect(source(undefined)).toBe(marked)
    expect(marked.getSnapshot()).toBe(false)
    const changes = vi.fn()
    const unsubscribe = marked.subscribe(changes)

    // A plugin's mark, registered from its own fiber as a feature package registers one.
    const occupant = await b.runtime.mount({
      inject: ['slots'],
      apply: (ctx: typeof b.runtime.ctx) => {
        ctx.slots.inject('conversation.hero.workspace.mark', () => ctx.slots.register({
          name: 'conversation.hero.workspace.mark', id: 'probe',
        }, () => null))
      },
    })
    expect(marked.getSnapshot()).toBe(true)
    expect(changes).toHaveBeenCalled()
    expect(b.runtime.slots.entries('conversation.hero.workspace.mark').map(entry => entry.options.id)).toEqual(['probe'])

    // Disposing the occupant's fiber withdraws its mark, and the control hears of it.
    changes.mockClear()
    await occupant.dispose()
    expect(b.runtime.slots.entries('conversation.hero.workspace.mark')).toEqual([])
    expect(marked.getSnapshot()).toBe(false)
    expect(changes).toHaveBeenCalled()
    unsubscribe()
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
    expect(b.runtime.slots.spec('conversation.hero.workspace.mark')).toBeUndefined()
    await b.runtime.dispose()
  })
})
