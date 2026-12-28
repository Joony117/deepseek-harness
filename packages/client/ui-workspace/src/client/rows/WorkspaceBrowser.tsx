/**
 * Renders workspace browsing and search in the sidebar. Rail actions request expansion from the shell. The
 * shared picker owns the add flow and errors, and Session row actions come from registered contributions.
 * @see [Header actions](../../../README.md#header-actions)
 */
import {
  type ComponentProps, type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState,
} from 'react'
import clsx from 'clsx'
import { BulkButton, BulkDeleteSessionsDialog } from './BulkDeleteSessions.tsx'
import { WorkspaceDialogs } from './WorkspaceDialogs.tsx'
import {
  AnimatedRows, HoverCardGroup, IconArchiveCheckOutlineRegular, IconArchiveOffOutlineRegular, IconArchiveOutlineRegular,
  IconChevronsUpDownOutlineRegular, IconClockOutlineRegular, IconCloseFillRegular,
  IconFlatListOutlineRegular, IconFolderCloseRegular, IconProjectAddOutlineRegular,
  IconQueueOutlineRegular, IconSearchOutlineRegular, IconSlidersTwoOutlineRegular,
  IconWorkspaceTreeOutlineRegular, isBehindModal, Menu, modalSelector, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  SessionListState, SessionSearchArchived, SessionSearchFrame, SessionSearchItem,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  DirectoryFlowOwnerProps, SessionBatchTarget, SessionDeleteConfirmRequest, SessionVersions, WorkspaceBrowserProps,
} from '../contract/slots.ts'
import type { ArchivedFilter, GroupNode, SessionNode, SessionOrderBy, SessionRowState } from '../tree.ts'
import {
  currentRowSessionId, deriveFlat, deriveGroups, deriveSearchResults, matchSessionMetadata, orderByRecency, owningGroupKey,
  sessionSearchIndex,
  owningParentFolder, pinCurrentBlank, reconcileManualOrder, sessionMemberIds, UNGROUPED_KEY,
} from '../tree.ts'
import { ProjectRowItem, type RowClickModifiers, SessionNodeItem } from './Rows.tsx'
import { SearchResultItem } from './SearchResultItem.tsx'
import { FLAT_SESSION_ORDER_KEY, type SessionGroupBy } from '../stores.ts'
import { WorkspacePickFlow, type WorkspacePickFlowHandle } from '../WorkspacePicker.tsx'
import css from './WorkspaceBrowser.module.css'

/** Pause between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 150
/** `session.searchStream` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500
/** Non-blank Session rows visible per Workspace while no Session raises its watermark. */
const SESSION_WATERMARK_BASE = 5
/** Highest watermark that attention-bearing Sessions raise automatically; Show more and search reveals may exceed it. */
const SESSION_WATERMARK_AUTO_MAX = 50

/** Show the blank row plus the first `watermark` non-blank rows, in list order. */
function watermarkRows(sessions: readonly SessionNode[], watermark: number): {
  rows: readonly SessionNode[]
  hiddenCount: number
} {
  let count = 0
  const rows = sessions.filter((session) => {
    if (session.blank) return true
    count += 1
    return count <= watermark
  })
  return { rows, hiddenCount: sessions.length - rows.length }
}

/**
 * Smallest watermark that covers every non-blank row within the automatic maximum that is running, has a running
 * child, awaits the user, carries an unread completion, or is current, and the reveal target at any position.
 */
function requiredWatermark(
  sessions: readonly SessionNode[],
  current: SessionId | undefined,
  revealSessionId: SessionId | undefined,
): number {
  let index = 0
  let required = 0
  for (const session of sessions) {
    if (session.blank) continue
    index += 1
    const attention = index <= SESSION_WATERMARK_AUTO_MAX && (
      session.running || session.runningSubagentCount > 0 || session.pendingInteraction !== undefined
      || session.completed || session.id === current
    )
    if (attention || session.id === revealSessionId) required = index
  }
  return required
}

/** Raise each listed group's watermark to its requirement; returns `marks` itself when nothing rises. */
function raiseWatermarks(
  marks: Readonly<Record<string, number>>,
  required: ReadonlyMap<string, number>,
): Readonly<Record<string, number>> {
  let raised = marks
  for (const [key, watermark] of required) {
    if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark }
  }
  return raised
}

/** Keep controlled input and RPC payload inside the session.searchStream wire contract. */
function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll('\0', '')
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  const next = withoutNul.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--
  return withoutNul.slice(0, end)
}

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/** Grouping, ordering, and archived-filter menu; own open state so it resets with the wide chrome. */
function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t }: {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  archivedFilter: ArchivedFilter
  onGroupPick: (mode: SessionGroupBy) => void
  onOrderPick: (mode: SessionOrderBy) => void
  onArchivedFilterPick: (filter: ArchivedFilter) => void
  t: WorkspaceBrowserProps['t']
}) {
  const [open, setOpen] = useState(false)
  const closeOptions = useCallback((): void => { setOpen(false) }, [])
  const selectOption = useCallback((id: string): void => {
    if (id === 'workspace' || id === 'workspace-tree' || id === 'flat') onGroupPick(id)
    else if (id === 'manual' || id === 'updated') onOrderPick(id)
    else if (id === 'hide-archived') onArchivedFilterPick('default')
    else if (id === 'show-archived') onArchivedFilterPick('show')
    else if (id === 'only-archived') onArchivedFilterPick('only')
    setOpen(false)
  }, [onArchivedFilterPick, onGroupPick, onOrderPick])
  return (
    <Menu
      open={open}
      onClose={closeOptions}
      items={[
        { type: 'label' as const, id: 'group-by', text: t('groupBy.label') },
        { id: 'workspace', label: t('groupBy.workspace'), icon: <IconFolderCloseRegular /> },
        { id: 'workspace-tree', label: t('groupBy.workspaceTree'), icon: <IconWorkspaceTreeOutlineRegular /> },
        { id: 'flat', label: t('groupBy.flat'), icon: <IconFlatListOutlineRegular /> },
        { type: 'separator' as const, id: 'order-by-separator' },
        { type: 'label' as const, id: 'order-by', text: t('orderBy.label') },
        { id: 'manual', label: t('orderBy.manual'), icon: <IconChevronsUpDownOutlineRegular /> },
        { id: 'updated', label: t('orderBy.updated'), icon: <IconClockOutlineRegular /> },
        { type: 'separator' as const, id: 'archived-filter-separator' },
        { type: 'label' as const, id: 'filter-by', text: t('filterBy.label') },
        { id: 'hide-archived', label: t('viewOptions.hideArchived'), icon: <IconArchiveOffOutlineRegular /> },
        { id: 'show-archived', label: t('viewOptions.showArchived'), icon: <IconQueueOutlineRegular /> },
        { id: 'only-archived', label: t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutlineRegular /> },
      ]}
      selectedIds={[
        groupBy,
        orderBy,
        { default: 'hide-archived', show: 'show-archived', only: 'only-archived' }[archivedFilter],
      ]}
      onSelect={selectOption}
      align="end"
      dense
      listClassName={css.viewOptionsMenu}
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={(
        <Tooltip label={t('viewOptions.label')} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={clsx(css.iconButton, css.wide)}
            aria-label={t('viewOptions.label')}
            onClick={() => { setOpen(v => !v) }}
          >
            <IconSlidersTwoOutlineRegular />
          </button>
        </Tooltip>
      )}
    />
  )
}

/** In-flight root-row drag: source identity plus the current insert marker. */
interface DragState {
  /** Workspace id, or {@link UNGROUPED_KEY} for the browser-local loose-session account. */
  accountKey: string
  sessionId: SessionNode['id']
  /** Source row was pinned at drag start; drop targets share the pinned block. */
  pinned: boolean
  /** Row the marker sits on and which half (insert above/below it). */
  over: { id: SessionNode['id']; half: 'before' | 'after' } | null
}

/** Apply a visible drop to the complete account without removing hidden members. */
function sessionDragOrder(
  order: readonly SessionId[],
  rows: readonly SessionNode[],
  drag: DragState,
  over: NonNullable<DragState['over']>,
): SessionId[] | undefined {
  const source = rows.find(row => row.id === drag.sessionId)
  const target = rows.find(row => row.id === over.id)
  if (source === undefined || target === undefined || source.blank
    || source.pinned !== drag.pinned || target.pinned !== drag.pinned
    || source.id === target.id || !order.includes(source.id)) return
  const section = rows.filter(row => row.pinned === drag.pinned)
  const sourceIndex = section.findIndex(row => row.id === source.id)
  const withoutSource = section.filter(row => row.id !== source.id)
  const insertAt = withoutSource.findIndex(row => row.id === target.id) + (over.half === 'after' ? 1 : 0)
  if (insertAt === sourceIndex) return
  const next = order.filter(id => id !== source.id)
  const targetIndex = next.indexOf(target.id)
  if (targetIndex === -1) return
  next.splice(targetIndex + (over.half === 'after' ? 1 : 0), 0, source.id)
  return pinCurrentBlank(next, rows.find(row => row.blank)?.id)
}

/** In-flight Workspace-row drag: source identity plus the current marker. */
interface WorkspaceDragState {
  workspaceId: WorkspaceId
  over: { id: WorkspaceId; half: 'before' | 'after' } | null
}

/** Resolve an insertion side across the Workspace header, descendants, and Sessions. */
function workspaceGroupHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

type SessionTreeProps = Pick<
  WorkspaceBrowserProps,
  'startSession' | 'open' | 'renderFactorySlot' | 'useContextMenuOpener' | 'useContextMenu'
  | 'insertWorkspaceBefore' | 't'
  | 'useSessionAccess' | 'useWorkspaceAccess'
> & PropsRenderSlots<
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
> & {
  shortcuts: readonly import('@deepseek-ai/dsh-client-shortcuts/client').ShortcutCatalogEntry[]
  /** Always-mounted Session list snapshot. */
  list: SessionListState
  /** Host account home for POSIX hover-path abbreviation. */
  home?: string | undefined
  /** Workspaces in Host group order with browser-projected Session order. */
  workspaces: readonly WorkspaceView[]
  /** Browser-projected order for Sessions outside every Workspace. */
  ungroupedSessionIds: readonly SessionId[]
  /** Whether the current Workspace stream has a complete Host baseline. */
  workspaceReady: boolean
  /** Grouping, ordering, and filter changes replace the view without row motion. */
  animationResetKey: string
  /** Displayed groups and their visible Session order, shared with range selection. */
  projection: ReturnType<typeof useGroupedRows>
  /** Open Session after suppressing global panels. */
  current: SessionId | undefined
  /** Membership is separate from which Session is open. */
  selectedIds: ReadonlySet<SessionId>
  onSelectionClick: (id: SessionId, modifiers: RowClickModifiers) => void
  /** Persist one Workspace group's expansion. */
  setGroupExpanded: (key: string, expanded: boolean) => void
  /** Save a drag order and select Manual. */
  setSessionOrder: (accountKey: string, order: readonly string[]) => void
  /** Registry-global pin and archive sets plus the archived-visibility choice. */
  rowState: SessionRowState
  /** Switch the archived filter back to the default hide-archived view. */
  onLeaveArchivedOnly: () => void
  /** Open the rename dialog from a row title double-click. */
  onSessionRenameRequest: (sessionId: SessionNode['id'], currentTitle: string) => void
  /** One Session chosen from search that must be exposed and scrolled into view. */
  revealSessionId?: SessionId | undefined
  /** Acknowledge that the chosen Session row has been revealed. */
  onSessionRevealed: (sessionId: SessionId) => void
}

/** The list-empty placeholder — a glyph over the text; the archived-only view names its filter and offers the way back. */
function EmptySessions({ rowState, onLeaveArchivedOnly, t }: Pick<SessionTreeProps, 'rowState' | 'onLeaveArchivedOnly' | 't'>) {
  const archivedOnly = rowState.archivedFilter === 'only'
  return (
    <div className={css.emptyState} data-row-key="empty">
      {archivedOnly ? <IconArchiveOutlineRegular size={24} /> : <IconQueueOutlineRegular size={24} />}
      <div>{archivedOnly ? t('empty.noneArchived') : t('empty.none')}</div>
      {archivedOnly && (
        <button type="button" className={css.emptyAction} onClick={onLeaveArchivedOnly}>
          {t('empty.viewOthers')}
        </button>
      )}
    </div>
  )
}

/**
 * Whether one Workspace key sits inside a group root, following the nesting map.
 * @param parents - parent Workspace of each key; an absent entry ends the chain.
 * @param key - Workspace key to test.
 * @param root - group key the chain must reach.
 * @returns true when `key` is `root` or nested below it.
 */
function withinGroupOf(parents: ReadonlyMap<string, WorkspaceId | undefined>, key: string, root: string): boolean {
  for (let owner: string | undefined = key; owner !== undefined; owner = parents.get(owner)) {
    if (owner === root) return true
  }
  return false
}

/** One project row of the tree, bound to the group it expands and creates Sessions in. */
function GroupProjectRow({ group, parents, dropWatermarks, setGroupExpanded, startSession, ...rest }:
Omit<ComponentProps<typeof ProjectRowItem>, 'group' | 'onToggle' | 'onCreate'> & {
  readonly group: GroupNode
  readonly parents: ReadonlyMap<string, WorkspaceId | undefined>
  readonly dropWatermarks: (drop: (key: string) => boolean) => void
  readonly setGroupExpanded: (key: string, expanded: boolean) => void
  readonly startSession: (workspaceId: WorkspaceId) => void
}) {
  const toggle = useCallback((): void => {
    if (group.expanded) dropWatermarks(key => withinGroupOf(parents, key, group.key))
    setGroupExpanded(group.key, !group.expanded)
  }, [dropWatermarks, group.expanded, group.key, parents, setGroupExpanded])
  const create = useCallback((workspaceId: WorkspaceId): void => {
    setGroupExpanded(group.key, true)
    startSession(workspaceId)
  }, [group.key, setGroupExpanded, startSession])
  return <ProjectRowItem {...rest} group={group} onToggle={toggle} onCreate={create} />
}

function orderSummariesOf(list: SessionListState): SessionListState['byId'] {
  return list.byId
}

/** Both recency sorting and manual reconciliation read only presence and update time. */
function sameRecency(previous: SessionListState['byId'], next: SessionListState['byId']): boolean {
  if (previous === next) return true
  const ids = Object.keys(previous) as SessionId[]
  return ids.length === Object.keys(next).length && ids.every(id => previous[id]?.updatedAt === next[id]?.updatedAt)
}

function sameMembers(previous: readonly SessionId[], next: readonly SessionId[]): boolean {
  return previous.length === next.length && previous.every((id, index) => id === next[index])
}

/** Derive both range order and rendered groups from the same expansion and watermark state. */
function useGroupedRows({
  active, list, workspaces, ungroupedSessionIds, rowState, workspaceReady, current, revealSessionId,
  nestWorkspaces, groupExpansion, setGroupExpanded, statuses,
}: Pick<SessionTreeProps, 'list' | 'workspaces' | 'ungroupedSessionIds' | 'rowState' | 'workspaceReady'
  | 'current' | 'revealSessionId' | 'setGroupExpanded'> & {
    active: boolean
    nestWorkspaces: boolean
    groupExpansion: Readonly<Record<string, boolean>>
    statuses: SessionStatusSnapshot
  }) {
  const revealGroup = !active || revealSessionId === undefined || !workspaceReady
    ? undefined
    : owningGroupKey(workspaces, revealSessionId)
  // Per-group raised watermarks; an absent key means the base watermark.
  const [storedWatermarks, setStoredWatermarks] = useState<Readonly<Record<string, number>>>({})
  // Advances on user-driven watermark changes so AnimatedRows settles them; automatic raises animate.
  const [watermarkMotionKey, setWatermarkMotionKey] = useState(0)
  const currentGroup = !active || current === undefined || !workspaceReady
    ? undefined
    : owningGroupKey(workspaces, current)
  useEffect(() => {
    if (current === undefined || currentGroup === undefined || Object.hasOwn(groupExpansion, currentGroup)) return
    setGroupExpanded(currentGroup, true)
  }, [current, currentGroup, setGroupExpanded, groupExpansion])
  const parents = useMemo(() => {
    if (!nestWorkspaces) return new Map<string, WorkspaceId | undefined>()
    const keysByPath = new Map(workspaces.map(workspace => [workspace.path, workspace.workspaceId]))
    const paths = [...keysByPath.keys()]
    return new Map<string, WorkspaceId | undefined>(workspaces.map((workspace) => {
      const path = owningParentFolder(workspace.path, paths)
      return [workspace.workspaceId, path === undefined ? undefined : keysByPath.get(path)]
    }))
  }, [nestWorkspaces, workspaces])
  const currentAncestors = useMemo(() => {
    const keys = new Set<string>()
    for (let key = currentGroup === undefined ? undefined : parents.get(currentGroup); key !== undefined; key = parents.get(key)) {
      keys.add(key)
    }
    return keys
  }, [currentGroup, parents])
  const expandedGroups = useMemo(() => {
    const ancestorKeys = new Set<string | undefined>(parents.values())
    return [...workspaces.map(workspace => workspace.workspaceId), UNGROUPED_KEY]
      .filter(key => groupExpansion[key] ?? ancestorKeys.has(key))
  }, [groupExpansion, parents, workspaces])
  const groups = useMemo(
    () => active ? deriveGroups(list, workspaces, rowState, statuses, {
      expandedGroups,
      ungroupedOrder: ungroupedSessionIds,
    }) : [],
    [active, list, workspaces, rowState, statuses, expandedGroups, ungroupedSessionIds],
  )
  useEffect(() => {
    for (let key = revealGroup; key !== undefined; key = parents.get(key)) {
      if (groupExpansion[key] === false || (key === revealGroup && groupExpansion[key] !== true)) {
        setGroupExpanded(key, true)
      }
    }
  }, [groupExpansion, parents, revealGroup, setGroupExpanded])
  const baselines = new Map(groups.map(group => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(
    group.sessions,
    current,
    group.key === revealGroup ? revealSessionId : undefined,
  ))]))
  const foldedKeys = new Set(groups.filter(group => !group.expanded).map(group => group.key))
  const underFoldedAncestor = (key: string): boolean => {
    for (let owner = parents.get(key); owner !== undefined; owner = parents.get(owner)) {
      if (foldedKeys.has(owner)) return true
    }
    return false
  }
  // A group hidden by a folded ancestor keeps its own expansion and rows but must not raise its watermark.
  const requiredWatermarks = new Map([...baselines].filter(([key]) => !underFoldedAncestor(key)))
  const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks)
  if (!active && Object.keys(storedWatermarks).length > 0) setStoredWatermarks({})
  // Raising during render keeps the watermark monotonic without committing a lower frame first.
  if (sessionWatermarks !== storedWatermarks) setStoredWatermarks(marks => raiseWatermarks(marks, requiredWatermarks))
  const dropWatermarks = useCallback((drop: (key: string) => boolean): void => {
    if (!Object.keys(storedWatermarks).some(drop)) return
    setStoredWatermarks(marks => Object.fromEntries(Object.entries(marks).filter(([key]) => !drop(key))))
    setWatermarkMotionKey(key => key + 1)
  }, [storedWatermarks])
  const childrenByParent = useMemo(() => {
    const rendered = new Set(groups.map(group => group.key))
    const children = new Map<string | undefined, GroupNode[]>()
    for (const group of groups) {
      // The archived-only view drops empty groups, so an ancestor may be
      // absent; nest under the nearest rendered one.
      let parent = parents.get(group.key)
      while (parent !== undefined && !rendered.has(parent)) parent = parents.get(parent)
      const siblings = children.get(parent)
      if (siblings === undefined) children.set(parent, [group])
      else siblings.push(group)
    }
    return children
  }, [groups, parents])
  const { rootGroups, visibleRows, order } = useMemo(() => {
    const rootGroups = childrenByParent.get(undefined) ?? []
    const visibleRows = new Map<string, ReturnType<typeof watermarkRows>>()
    const order: SessionId[] = []
    const visit = (group: GroupNode): void => {
      if (group.expanded) childrenByParent.get(group.key)?.forEach(visit)
      const visible = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE)
      visibleRows.set(group.key, visible)
      for (const row of visible.rows) if (!row.blank) order.push(row.id)
    }
    rootGroups.forEach(visit)
    return { rootGroups, visibleRows, order }
  }, [childrenByParent, sessionWatermarks])
  return {
    groups, parents, currentAncestors, revealGroup, rootGroups, childrenByParent, baselines, sessionWatermarks,
    watermarkMotionKey, setWatermarkMotionKey, setStoredWatermarks, dropWatermarks, visibleRows, order,
  }
}

/** The scrolling Session tree and its drag targets. */
function SessionTree({
  list, startSession, open, workspaces, ungroupedSessionIds, selectedIds, onSelectionClick,
  rowState, onLeaveArchivedOnly,
  workspaceReady, animationResetKey, current, useSessionAccess, useWorkspaceAccess,
  onSessionRenameRequest,
  renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu,
  insertWorkspaceBefore,
  projection, setGroupExpanded,
  setSessionOrder, home, t,
  revealSessionId, onSessionRevealed, shortcuts,
}: SessionTreeProps) {
  const {
    groups, parents, currentAncestors, revealGroup, rootGroups, childrenByParent, baselines, sessionWatermarks,
    watermarkMotionKey, setWatermarkMotionKey, setStoredWatermarks, dropWatermarks, visibleRows,
  } = projection
  const revealSession = useCallback((node: SessionNode): void => { onSessionRevealed(node.id) }, [onSessionRevealed])
  // Transient drag marker state; the selected mode owns the resulting order.
  const [drag, setDrag] = useState<DragState | null>(null)
  const sessionDropCommitted = useRef(false)
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null)
  const workspaceDropCommitted = useRef(false)
  const nativeDragActive = drag !== null || workspaceDrag !== null
  useNativeDragAcceptance(nativeDragActive)
  const now = Date.now()
  const commitSessionDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (sessionDropCommitted.current) return
    sessionDropCommitted.current = true
    setDrag(null)
    const group = groups.find(candidate => candidate.key === activeDrag.accountKey)
    if (group === undefined) return
    if (over.id === activeDrag.sessionId) return
    const accountSessionIds = activeDrag.accountKey === UNGROUPED_KEY
      ? ungroupedSessionIds
      : workspaces.find(workspace => workspace.workspaceId === activeDrag.accountKey)?.sessionIds
    if (accountSessionIds === undefined) return
    const renderedSessions = visibleRows.get(group.key)?.rows
    if (renderedSessions === undefined) return
    const nextOrder = sessionDragOrder(accountSessionIds, renderedSessions, activeDrag, over)
    if (nextOrder !== undefined) setSessionOrder(activeDrag.accountKey, nextOrder)
  }
  const commitWorkspaceDrag = (
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState['over']>,
  ): void => {
    if (workspaceDropCommitted.current) return
    workspaceDropCommitted.current = true
    setWorkspaceDrag(null)
    const owner = parents.get(activeDrag.workspaceId)
    const siblings = workspaces.filter(workspace => parents.get(workspace.workspaceId) === owner)
    const rowIndex = siblings.findIndex(workspace => workspace.workspaceId === over.id)
    if (rowIndex === -1) return
    const anchor = over.half === 'before' ? over.id : siblings[rowIndex + 1]?.workspaceId
    if (anchor === activeDrag.workspaceId) return
    const sourceIndex = siblings.findIndex(workspace => workspace.workspaceId === activeDrag.workspaceId)
    const anchorIndex = anchor === undefined
      ? siblings.length
      : siblings.findIndex(workspace => workspace.workspaceId === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason: unknown) => {
      console.warn('workspace reorder rejected:', reason)
    })
  }
  const workspaceDropAtListStart = rootGroups[0]?.workspaceId !== undefined
    && workspaceDrag?.over?.id === rootGroups[0].workspaceId
    && workspaceDrag.over.half === 'before'

  const rowKeys: string[] = groups.length === 0 ? ['empty'] : []
  const renderGroup = (group: GroupNode, depth: number): ReactNode => {
    const workspaceId = group.workspaceId
    const children = childrenByParent.get(group.key) ?? []
    const compatibleDrag = workspaceDrag !== null && parents.get(workspaceDrag.workspaceId) === parents.get(group.key)
    const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE
    const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE)
    const visible = visibleRows.get(group.key) ?? watermarkRows(group.sessions, watermark)
    const sessionsExpanded = visible.hiddenCount === 0
    rowKeys.push(`workspace:${group.key}`)
    const childRows = group.expanded ? children.map(child => renderGroup(child, depth + 1)) : []
    const sessions = visible.rows
    for (const node of sessions) rowKeys.push(`session:${node.id}`)
    if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${group.key}`)
    const workspaceMarker = workspaceId !== undefined && workspaceDrag?.over?.id === workspaceId
      ? workspaceDrag.over.half
      : null
    const workspaceDragProps = workspaceId === undefined ? undefined : {
      start: () => {
        workspaceDropCommitted.current = false
        setWorkspaceDrag({ workspaceId, over: null })
      },
      end: () => {
        if (workspaceDrag?.over !== null && workspaceDrag?.over !== undefined) {
          commitWorkspaceDrag(workspaceDrag, workspaceDrag.over)
        } else {
          setWorkspaceDrag(null)
        }
        workspaceDropCommitted.current = false
      },
    }
    const hoverWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        setWorkspaceDrag(active => active === null
          ? active
          : { ...active, over: { id: workspaceId, half } })
      }
    const dropWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half })
      }
    return (
    // Group section: header, descendant Workspaces, and own Session rows. The
    // inter-group breathing room is the section's own margin
    // (WorkspaceBrowser.module.css).
      <div
        key={group.key}
        style={{ '--dsh-workspace-indent': `${depth * 12}px` } as CSSProperties}
        className={clsx(
          css.groupSection,
          workspaceMarker === 'before' && css.workspaceDropBefore,
          workspaceMarker === 'after' && css.workspaceDropAfter,
        )}
        onDragOver={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (hoverWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.stopPropagation()
            if (hoverWorkspace === undefined) {
              e.dataTransfer.dropEffect = 'none'
              if (workspaceDrag.over !== null) setWorkspaceDrag({ ...workspaceDrag, over: null })
            } else {
              e.dataTransfer.dropEffect = 'move'
              hoverWorkspace(workspaceGroupHalf(e))
            }
          }}
        onDrop={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (dropWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.stopPropagation()
            if (dropWorkspace === undefined) {
              workspaceDropCommitted.current = true
              setWorkspaceDrag(null)
            } else {
              dropWorkspace(workspaceGroupHalf(e))
            }
          }}
      >
        <GroupProjectRow
          newShortcut={shortcuts.find(row => row.id === 'session.new')}
          group={group}
          renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu} useContextMenuOpener={useContextMenuOpener}
          useWorkspaceAccess={useWorkspaceAccess}
          containsCurrentDescendant={currentAncestors.has(group.key)}
          home={home}
          t={t}
          parents={parents}
          dropWatermarks={dropWatermarks}
          setGroupExpanded={setGroupExpanded}
          startSession={startSession}
          drag={workspaceDragProps}
        />
        {childRows.length > 0 && (
          <div role="group">
            {childRows}
          </div>
        )}
        {sessions.map((node) => {
        // Session drag never leaves its browser-local account, and pinned
        // rows reorder only within their leading pinned block.
          const sameGroupDrag = drag !== null && drag.accountKey === group.key
          const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          const dragProps = {
            start: () => {
              sessionDropCommitted.current = false
              setDrag({ accountKey: group.key, sessionId: node.id, pinned: node.pinned, over: null })
            },
            active: compatibleTarget,
            marker: sameGroupDrag && drag.over?.id === node.id ? drag.over.half : null,
            hover: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates hover on `active`, which is false while the drag state is null. */
              setDrag(d => (d === null ? d : {
                ...d, over: { id: node.id, half: normalizeHalf(half) },
              }))
            },
            drop: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates drop on `active`, which is false while the drag state is null. */
              if (drag === null) return
              commitSessionDrag(drag, { id: node.id, half: normalizeHalf(half) })
            },
            end: (claimed: boolean) => {
              if (!claimed && drag?.over !== null && drag?.over !== undefined) commitSessionDrag(drag, drag.over)
              else setDrag(null)
              sessionDropCommitted.current = false
            },
          }
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={current}
              now={now}
              onOpen={open}
              multiSelected={selectedIds.size === 0 ? undefined : selectedIds.has(node.id)}
              onSelectionClick={node.blank ? undefined : onSelectionClick}
              onRenameRequest={onSessionRenameRequest}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              onReveal={node.id === revealSessionId && group.key === revealGroup ? revealSession : undefined}
              drag={dragProps}
              home={home}
              useSessionAccess={useSessionAccess}
              t={t}
            />
          )
        })}
        {collapsed.hiddenCount > 0 && (
          <button
            type="button"
            className={css.sessionOverflowButton}
            data-row-key={`overflow:${group.key}`}
            aria-expanded={sessionsExpanded}
            onClick={() => {
              if (sessionsExpanded) {
                dropWatermarks(key => key === group.key)
                return
              }
              setStoredWatermarks(marks => ({
                ...marks,
                [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE,
              }))
              setWatermarkMotionKey(key => key + 1)
            }}
          >
            {sessionsExpanded
              ? t('sessions.collapse')
              : t('sessions.expand', { n: visible.hiddenCount })}
          </button>
        )}
      </div>
    )
  }

  const groupRows = rootGroups.map(group => renderGroup(group, 0))
  return (
    <HoverCardGroup className={clsx(css.treeBody, css.wide)}>
      {workspaceDropAtListStart && <span className={css.listTopDropIndicator} aria-hidden="true" />}
      <AnimatedRows
        className={clsx(css.list, workspaceDropAtListStart && css.listTopDropActive)}
        role="tree"
        ariaMultiselectable
        label={t('section.sessions')}
        rowKeys={rowKeys}
        ready={list.phase === 'ready' && workspaceReady && !nativeDragActive}
        resetKey={JSON.stringify([animationResetKey, watermarkMotionKey])}
      >
        {groups.length === 0 && (
          <EmptySessions rowState={rowState} onLeaveArchivedOnly={onLeaveArchivedOnly} t={t} />
        )}
        {groupRows}
      </AnimatedRows>
    </HoverCardGroup>
  )
}

/** The flat "In one list" body: every session is one draggable top-level row. */
function FlatList({
  list, sessionIds, rowState, onLeaveArchivedOnly, useSessionAccess, open, onSessionRenameRequest,
  current, rows, selectedIds, onSelectionClick, setSessionOrder, workspaceReady, animationResetKey,
  revealSessionId, onSessionRevealed, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, home, t,
}: Pick<
  SessionTreeProps,
  | 'selectedIds' | 'onSelectionClick'
  | 'useSessionAccess'
  | 'open'
  | 'onSessionRenameRequest'
  | 'renderSlot'
  | 'renderFactorySlot' | 'useContextMenuOpener' | 'useContextMenu'
  | 'current'
  | 'setSessionOrder'
  | 'workspaceReady'
  | 'animationResetKey'
  | 'revealSessionId'
  | 'onSessionRevealed'
  | 'rowState'
  | 'onLeaveArchivedOnly'
  | 'home'
  | 't'
> & {
  list: SessionListState
  rows: readonly SessionNode[]
  sessionIds: readonly SessionId[]
}) {
  const revealSession = useCallback((node: SessionNode): void => { onSessionRevealed(node.id) }, [onSessionRevealed])
  const [drag, setDrag] = useState<DragState | null>(null)
  const dropCommitted = useRef(false)
  useNativeDragAcceptance(drag !== null)
  const commitDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (dropCommitted.current) return
    dropCommitted.current = true
    setDrag(null)
    const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over)
    if (nextOrder !== undefined) setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder)
  }
  const now = Date.now()
  return (
    <HoverCardGroup className={clsx(css.treeBody, css.wide)}>
      <AnimatedRows
        className={clsx(css.list, css.flatList)}
        role="tree"
        ariaMultiselectable
        label={t('section.sessions')}
        rowKeys={rows.length === 0 ? ['empty'] : rows.map(row => `session:${row.id}`)}
        ready={list.phase === 'ready' && workspaceReady && drag === null}
        resetKey={animationResetKey}
      >
        {rows.length === 0 && (
          <EmptySessions rowState={rowState} onLeaveArchivedOnly={onLeaveArchivedOnly} t={t} />
        )}
        {rows.map((node) => {
          const active = drag !== null && drag.pinned === node.pinned
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={current}
              now={now}
              onOpen={open}
              multiSelected={selectedIds.size === 0 ? undefined : selectedIds.has(node.id)}
              onSelectionClick={node.blank ? undefined : onSelectionClick}
              onRenameRequest={onSessionRenameRequest}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              onReveal={node.id === revealSessionId ? revealSession : undefined}
              useSessionAccess={useSessionAccess}
              drag={{
                start: () => {
                  dropCommitted.current = false
                  setDrag({ accountKey: FLAT_SESSION_ORDER_KEY, sessionId: node.id, pinned: node.pinned, over: null })
                },
                active,
                marker: active && drag.over?.id === node.id ? drag.over.half : null,
                hover: (half) => {
                  setDrag(current => current === null ? current : {
                    ...current, over: { id: node.id, half: normalizeHalf(half) },
                  })
                },
                drop: (half) => {
                  if (drag !== null) commitDrag(drag, { id: node.id, half: normalizeHalf(half) })
                },
                end: (claimed) => {
                  if (!claimed && drag?.over !== null && drag?.over !== undefined) commitDrag(drag, drag.over)
                  else setDrag(null)
                  dropCommitted.current = false
                },
              }}
              home={home}
              t={t}
            />
          )
        })}
      </AnimatedRows>
    </HoverCardGroup>
  )
}

interface RemoteSearchState {
  query: string
  /** `loading` may already carry the hits streamed so far. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  items: readonly SessionSearchItem[]
  hasMore: boolean
  progress?: Extract<SessionSearchFrame, { type: 'done' }>['progress']
  /** Whether the Host search covered all searchable history. */
  complete: boolean
}

/** Which archived Sessions the Host search returns under each sidebar archived filter. */
const ARCHIVED_SEARCH: Record<ArchivedFilter, SessionSearchArchived> = { default: 'exclude', show: 'include', only: 'only' }

/** Flat search body: local metadata matches plus the current Host result page. */
function SearchResults({
  list,
  statuses,
  open,
  onUnarchive,
  workspaces,
  archivedSessionIds,
  archivedFilter,
  query,
  remote,
  resultLimit,
  showMore,
  currentId,
  useSessionAccess,
  renderSlot,
  home,
  t,
}: Pick<WorkspaceBrowserProps, 'open' | 't' | 'useSessionAccess' | 'renderSlot'> & {
  list: SessionListState
  statuses: SessionStatusSnapshot
  currentId: SessionId | undefined
  /** Host account home for POSIX hover-path abbreviation. */
  home?: string | undefined
  workspaces: readonly WorkspaceView[]
  archivedSessionIds: readonly SessionNode['id'][]
  /** Search matches follow the archived filter selected for the list. */
  archivedFilter: ArchivedFilter
  /** Unarchive an archived result row in place. */
  onUnarchive: (id: SessionNode['id']) => void
  query: string
  remote: RemoteSearchState
  resultLimit: number
  /** Reveal the next page; activating More or scrolling the list area to its bottom calls this. */
  showMore: () => void
}) {
  const currentRemote: RemoteSearchState = remote.query === query
    ? remote
    : { query, status: 'loading' as const, items: [], hasMore: false, complete: true }
  // The Session list republishes while replies run; each republish updates the
  // previous index so unchanged titles, labels, and ids keep their preparation.
  const [built, setBuilt] = useState(() => ({
    list, workspaces, archivedSessionIds, archivedFilter,
    index: sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter),
  }))
  let index = built.index
  if (built.list !== list || built.workspaces !== workspaces
    || built.archivedSessionIds !== archivedSessionIds || built.archivedFilter !== archivedFilter) {
    index = sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter, built.index)
    setBuilt({ list, workspaces, archivedSessionIds, archivedFilter, index })
  }
  const local = useMemo(() => matchSessionMetadata(index, query), [index, query])
  const results = useMemo(
    () => deriveSearchResults(local, statuses, currentRemote, resultLimit),
    [local, statuses, currentRemote, resultLimit],
  )
  const now = Date.now()
  const loading = currentRemote.status === 'loading'
  const indexing = !currentRemote.complete && (currentRemote.progress?.state ?? 'indexing') === 'indexing'
  const skeleton = (loading || indexing || results.hasMore) && (
    <span className={css.skeletonRow} aria-hidden="true">
      <span className={css.skeletonDot} />
      <span className={css.skeletonBars}>
        <span className={css.skeletonBar} />
        <span className={clsx(css.skeletonBar, css.skeletonBarWide)} />
      </span>
    </span>
  )
  const more = useRef<HTMLButtonElement>(null)
  const moreShown = !loading && results.hasMore
  // Scrolling the list area to its bottom reveals the next page. Only a scroll counts, so More that shows on a short
  // first page waits for an activation. Focusing More scrolls it just into view, which can reach the bottom, so no
  // scroll loads a page while More has focus; its activation does.
  useEffect(() => {
    if (!moreShown) return
    const area = more.current?.closest('[data-sidebar-list-area]')
    /* v8 ignore next -- React attaches More before this effect runs, and search results render inside the list area. */
    if (area == null) return
    const reachBottom = (): void => {
      if (area.ownerDocument.activeElement === more.current) return
      if (area.scrollTop > 0 && Math.ceil(area.scrollTop + area.clientHeight) >= area.scrollHeight) showMore()
    }
    area.addEventListener('scroll', reachBottom, { passive: true })
    return () => { area.removeEventListener('scroll', reachBottom) }
  }, [moreShown, showMore])

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={css.list}>
        <div className={css.searchTree} role="tree" aria-label={t('search.results.aria')}>
          {results.items.map(result => (
            <SearchResultItem
              key={result.id}
              result={result}
              query={query}
              currentId={currentId}
              onOpen={open}
              onUnarchive={onUnarchive}
              useSessionAccess={useSessionAccess}
              now={now}
              renderSlot={renderSlot}
              home={home}
              t={t}
            />
          ))}
        </div>
        {moreShown ? (
          <button ref={more} type="button" className={css.searchMore} aria-label={t('search.more')} onClick={showMore}>
            <span className={css.skeletonPulse}>{skeleton}</span>
          </button>
        ) : skeleton && (
          <div role="status" className={clsx(css.searchTail, css.skeletonPulse)} aria-label={t('search.pending')}>
            {skeleton}
            {results.items.length === 0 && skeleton}
          </div>
        )}
        {!skeleton && results.items.length === 0 && currentRemote.status === 'unavailable' && (
          <div className={css.empty}>{t('search.metadataOnly')}</div>
        )}
        {!skeleton && results.items.length === 0 && (currentRemote.status === 'ready' || currentRemote.status === 'error') && (
          <div className={css.empty}>{t('search.noMatches')}</div>
        )}
      </div>
    </div>
  )
}

interface Selection {
  readonly ids: readonly SessionId[]
  readonly anchor: SessionId | undefined
  readonly request: readonly SessionDeleteConfirmRequest[] | null
}

const EMPTY_SELECTION: Selection = { ids: [], anchor: undefined, request: null }

/** A filter, collapse, watermark change or Host update can hide rows without a click. */
function onSelectionPrune(selection: Selection, visible: ReadonlySet<SessionId>, versions: SessionVersions): Selection {
  const { anchor, ids, request } = selection
  if (request !== null) {
    const targets = request.filter(target =>
      visible.has(target.sessionId) && versions.get(target.sessionId) === target.version)
    if (targets.length === request.length) return selection
    if (targets.length === 0) return EMPTY_SELECTION
    return { ids: targets.map(target => target.sessionId), anchor: undefined, request: targets }
  }
  const nextAnchor = anchor !== undefined && visible.has(anchor) ? anchor : undefined
  if (anchor === nextAnchor && ids.every(id => visible.has(id))) return selection
  return { ids: ids.filter(id => visible.has(id)), anchor: nextAnchor, request: null }
}

/**
 * Render the browsing region.
 * @param props - composed slot props (shell owner share + store + injected actions).
 * @returns the region element tree.
 */
export function WorkspaceBrowser({
  wide,
  collapsed,
  useDocumentPortal,
  usePanelInfo,
  expandSidebar,
  useSectionScroller,
  useSessions,
  useSessionStatus,
  useSessionAccess,
  useWorkspaceAccess,
  useWorkspaces,
  useStore,
  actions,
  startSession,
  open,
  requestSessionRename,
  notifyArchivedNotOpenable,
  useWorkspaceActionRequest, settleWorkspaceAction,
  deleteWorkspace,
  insertWorkspaceBefore,
  unarchiveSession,
  archiveSessions, unarchiveSessions, canDelete, deleteSessions, dismissDeleteBatch,
  useSessionVersions, useSessionBatch, useBulkAccess,
  createWorkspace,
  searchSessions,
  searchResultLimit,
  useDirectoryFlow,
  useHeaderActionCount,
  useHostInfo,
  useSearchRetryMs,
  useSearchRetryMaxMs,
  useShortcuts,
  useWorkspaceShortcuts,
  requestSearch,
  requestAddWorkspace,
  closeAddWorkspace,
  setDirectoryBusy,
  renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu,
  t,
}: WorkspaceBrowserProps) {
  const home = useHostInfo(info => info.home)
  const searchRetryMs = useSearchRetryMs(ms => ms)
  const searchRetryMaxMs = useSearchRetryMaxMs(ms => ms)
  const shortcuts = useShortcuts(rows => rows)
  const searchShortcut = shortcuts.find(row => row.id === 'session.search')
  const addShortcut = shortcuts.find(row => row.id === 'workspace.add')
  const shortcutState = useWorkspaceShortcuts(state => state)
  // Ordering remains live while the rail or search replaces the list body.
  const list = useSessions(state => state)
  const orderSummaries = useSessions(orderSummariesOf, sameRecency)
  const flatMemberIds = useSessions(sessionMemberIds, sameMembers)
  const storedWorkspaces = useWorkspaces(state => state.items)
  // The resolved name, not `t`, is the memo dependency: the bound seat keeps
  // its identity across a language switch.
  const defaultWorkspaceName = t('workspace.defaultName')
  const workspaces = useMemo(
    () => storedWorkspaces.map(workspace => ({
      ...workspace,
      title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
    })),
    [storedWorkspaces, defaultWorkspaceName],
  )
  const workspacePhase = useWorkspaces(state => state.phase)
  const workspaceStreamState = useWorkspaces(state => state.state)
  const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
  const pinnedSessionIds = useWorkspaces(state => state.pinnedSessionIds)
  // Live occupancy of this surface's directory-flow hole (the same source the
  // flow reads): a composition without a picking affordance can add nothing.
  const directoryFlowAvailable = useDirectoryFlow(occupied => occupied)
  // Registered header actions. The rail's header is the add button alone, so only the wide header counts them.
  const headerActionCount = useHeaderActionCount(count => count)
  const headerActions = wide ? headerActionCount : 0
  const groupBy = useStore(s => s.groupBy)
  const orderBy = useStore(s => s.orderBy)
  // Persisted view blobs written before the archived filter existed rehydrate
  // without the field; they read as the default hide-archived view.
  const archivedFilter = useStore(s => s.archivedFilter ?? 'default')
  const groupExpansion = useStore(s => s.groupExpansion)
  const sessionOrderByAccount = useStore(s => s.sessionOrderByAccount)
  // Archived sessions are not openable: the row stays visible under the
  // filter but a click explains instead of navigating.
  const guardedOpen = useCallback((sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    open(sessionId)
  }, [archivedSessionIds, notifyArchivedNotOpenable, open])
  const leaveArchivedOnly = useCallback((): void => { actions.setArchivedFilter('default') }, [actions])
  const workspaceReady = workspacePhase === 'ready' && workspaceStreamState !== 'loading'
  const currentRowId = currentRowSessionId(list)
  const currentBlank = currentRowId !== undefined && list.byId[currentRowId]?.blank === true ? currentRowId : undefined
  const ungroupedMemberIds = useMemo(() => {
    const accounted = new Set(workspaces.flatMap(workspace => workspace.sessionIds))
    return list.ids.filter(id => !accounted.has(id))
  }, [list.ids, workspaces])
  const orderState = useMemo(
    () => ({ pinnedSessionIds, archivedSessionIds }),
    [archivedSessionIds, pinnedSessionIds],
  )
  const rowState = useMemo<SessionRowState>(
    () => ({ ...orderState, archivedFilter }),
    [orderState, archivedFilter],
  )
  const orderedWorkspaces = useMemo(() => workspaces.map((workspace) => {
    const memberIds = workspace.sessionIds
    const baseOrder = orderBy === 'updated'
      ? orderByRecency(memberIds, orderSummaries)
      : reconcileManualOrder(memberIds, sessionOrderByAccount[workspace.workspaceId], orderSummaries, orderState)
    return {
      ...workspace,
      sessionIds: pinCurrentBlank(
        baseOrder,
        currentBlank !== undefined && memberIds.includes(currentBlank) ? currentBlank : undefined,
      ),
    }
  }), [currentBlank, orderSummaries, orderBy, orderState, sessionOrderByAccount, workspaces])
  const orderedUngroupedSessionIds = useMemo(() => {
    const baseOrder = orderBy === 'updated'
      ? orderByRecency(ungroupedMemberIds, orderSummaries)
      : reconcileManualOrder(ungroupedMemberIds, sessionOrderByAccount[UNGROUPED_KEY], orderSummaries, orderState)
    return pinCurrentBlank(
      baseOrder,
      currentBlank !== undefined && ungroupedMemberIds.includes(currentBlank) ? currentBlank : undefined,
    )
  }, [currentBlank, orderSummaries, orderBy, orderState, sessionOrderByAccount, ungroupedMemberIds])
  const orderedFlatSessionIds = useMemo(() => {
    const baseOrder = orderBy === 'updated'
      ? orderByRecency(flatMemberIds, orderSummaries)
      : reconcileManualOrder(flatMemberIds, sessionOrderByAccount[FLAT_SESSION_ORDER_KEY], orderSummaries, orderState)
    return pinCurrentBlank(
      baseOrder,
      currentBlank !== undefined && flatMemberIds.includes(currentBlank) ? currentBlank : undefined,
    )
  }, [currentBlank, flatMemberIds, orderSummaries, orderBy, orderState, sessionOrderByAccount])
  const activeSessionOrders = useMemo<Readonly<Record<string, readonly SessionId[]>>>(() => Object.fromEntries([
    ...orderedWorkspaces.map(workspace => [workspace.workspaceId, workspace.sessionIds] as const),
    [UNGROUPED_KEY, orderedUngroupedSessionIds] as const,
    [FLAT_SESSION_ORDER_KEY, orderedFlatSessionIds] as const,
  ]), [orderedFlatSessionIds, orderedUngroupedSessionIds, orderedWorkspaces])
  useEffect(() => {
    if (workspacePhase !== 'ready') return
    actions.retainAccountKeys([
      UNGROUPED_KEY,
      FLAT_SESSION_ORDER_KEY,
      ...workspaces.map(workspace => workspace.workspaceId),
    ])
  }, [actions.retainAccountKeys, workspacePhase, workspaces])
  useEffect(() => {
    if (list.phase !== 'ready' || workspaceReady || orderBy !== 'manual' || currentBlank === undefined) return
    // A first prompt can end blank pinning before the Workspace baseline arrives.
    // Preserve saved members until that baseline can establish departures.
    const changed: Record<string, readonly string[]> = {}
    for (const [key, ids] of Object.entries(activeSessionOrders)) {
      if (key !== FLAT_SESSION_ORDER_KEY && workspacePhase !== 'ready') continue
      const saved = sessionOrderByAccount[key] ?? []
      if (ids[0] !== currentBlank || saved[0] === currentBlank) continue
      changed[key] = [currentBlank, ...saved.filter(id => id !== currentBlank)]
    }
    if (Object.keys(changed).length > 0) actions.syncSessionOrders(changed)
  }, [
    actions.syncSessionOrders,
    activeSessionOrders,
    currentBlank,
    list.phase,
    orderBy,
    sessionOrderByAccount,
    workspacePhase,
    workspaceReady,
  ])
  useEffect(() => {
    if (list.phase !== 'ready' || !workspaceReady || orderBy !== 'manual' || currentBlank === undefined) return
    const moved = Object.entries(activeSessionOrders).some(([key, ids]) =>
      ids[0] === currentBlank && sessionOrderByAccount[key]?.[0] !== currentBlank)
    if (moved) actions.syncSessionOrders(activeSessionOrders)
  }, [
    actions.syncSessionOrders,
    activeSessionOrders,
    currentBlank,
    list.phase,
    orderBy,
    sessionOrderByAccount,
    workspaceReady,
  ])
  const saveSessionOrder = useCallback((accountKey: string, order: readonly string[]): void => {
    actions.setSessionOrder(accountKey, order, activeSessionOrders)
  }, [actions, activeSessionOrders])
  // The query outlives the tree and the input (both wide-only) so collapsing
  // does not silently drop an in-progress filter.
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [searchSpacingMotionEnabled, setSearchSpacingMotionEnabled] = useState(false)
  const [lastSearchRequest, setLastSearchRequest] = useState(0)
  // Search state must commit before the effect expands the shell's external store.
  if (lastSearchRequest !== shortcutState.searchRequest) {
    setLastSearchRequest(shortcutState.searchRequest)
    if (shortcutState.searchRequest !== 0) {
      setSearchExpanded(true)
      setSearchSpacingMotionEnabled(wide)
    }
  }
  // Search gestures animate spacing; entering wide layout from the rail lands at its final geometry.
  if (!wide && searchSpacingMotionEnabled) setSearchSpacingMotionEnabled(false)
  const changeSearchExpanded = useCallback((expanded: boolean): void => {
    setSearchSpacingMotionEnabled(wide)
    setSearchExpanded(expanded)
  }, [wide])
  const [revealSessionId, setRevealSessionId] = useState<SessionId | undefined>(undefined)
  const normalizedQuery = sanitizeSearchQuery(query).trim()
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>({
    query: '',
    status: 'idle',
    items: [],
    hasMore: false,
    complete: true,
  })
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  const searchButton = useRef<HTMLButtonElement | null>(null)
  const deleteButton = useRef<HTMLButtonElement | null>(null)
  const header = useRef<HTMLDivElement | null>(null)
  // The list area is this section's own vertical scroller; the sidebar hands wheel
  // scrolling over its viewport to it once the navigation has moved away.
  const { bindScrollerRef } = useSectionScroller()
  const focusSearch = useCallback(() => {
    if (!isBehindModal(searchInput.current)) searchInput.current?.focus({ preventScroll: true })
  }, [])
  // Section-header ＋ opens the picker menu (same popover in wide and rail
  // states; the menu anchors on this button).
  const wsPickerOpen = shortcutState.addRequested
  const wsPlusRef = useRef<HTMLButtonElement>(null)
  const pickFlow = useRef<WorkspacePickFlowHandle>(null)
  // The flow below adopts a header action's directory as it adopts one of its own picks. An action that answers
  // after this region is gone finds no flow and adds nothing.
  const addWorkspace = useCallback(async (path: string): Promise<boolean> => await pickFlow.current?.adopt(path) ?? false, [])
  const workspaceActionRequest = useWorkspaceActionRequest(value => value)

  const Portal = useDocumentPortal()
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const current = panelActive ? undefined : currentRowId
  const statuses = useSessionStatus(state => state)
  const browsing = wide && normalizedQuery === ''
  const flat = browsing && groupBy === 'flat'
  const flatRows = useMemo(
    () => flat ? deriveFlat(list, orderedFlatSessionIds, rowState, statuses) : [],
    [flat, list, orderedFlatSessionIds, rowState, statuses],
  )
  const projection = useGroupedRows({
    active: browsing && !flat, list, current, workspaces: orderedWorkspaces, ungroupedSessionIds: orderedUngroupedSessionIds,
    rowState, statuses, workspaceReady, revealSessionId, nestWorkspaces: groupBy === 'workspace-tree',
    groupExpansion, setGroupExpanded: actions.setGroupExpanded,
  })
  const [selection, setSelection] = useState(EMPTY_SELECTION)
  const versions = useSessionVersions(value => value)
  const operation = useSessionBatch(value => value)
  const archiving = operation?.kind === 'archive'
  const batch = operation?.kind === 'delete' ? operation : null
  const ready = versions !== null && list.phase === 'ready' && list.state === 'idle' && workspaceReady && workspaceStreamState === 'idle'
  const selectable = browsing && !collapsed && !searchExpanded && !wsPickerOpen && !shortcutState.directoryBusy
  const visible = useMemo(() => {
    const listed = new Set(list.ids)
    const order = flat ? flatRows.filter(row => !row.blank).map(row => row.id) : projection.order
    return new Set(order.filter(id => listed.has(id)))
  }, [flat, flatRows, list.ids, projection.order])
  // Do not lose a selection to a transient loading snapshot, or admit an action until it is current.
  if (!selectable && selection !== EMPTY_SELECTION) setSelection(EMPTY_SELECTION)
  else if (ready) {
    const pruned = onSelectionPrune(selection, visible, versions)
    if (pruned !== selection) setSelection(pruned)
  }
  // Filtering affects the toolbar and retry only. A submitted pass owns its original display and results.
  const remaining = useMemo(() => {
    if (!batch || !selectable) return []
    return batch.targets.filter(target => visible.has(target.sessionId) && versions?.get(target.sessionId) === target.version)
  }, [batch, selectable, versions, visible])
  const ids = useMemo(() => batch ? remaining.map(target => target.sessionId) : selection.ids,
    [batch, remaining, selection.ids])
  const request = batch?.pending ? batch.targets : selection.request
  const targets = request ?? remaining
  const confirming = batch !== null || request !== null
  const selectedIds = useMemo(() => new Set(ids), [ids])
  const clearSelection = useCallback((): void => { setSelection(EMPTY_SELECTION) }, [])
  const onSelectionClick = useCallback((id: SessionId, modifiers: RowClickModifiers): void => {
    if (!selectable || !ready || !visible.has(id) || archiving || confirming) return
    setSelection((previous) => {
      if (!modifiers.shiftKey) {
        const next = previous.ids.includes(id) ? previous.ids.filter(item => item !== id) : [...previous.ids, id]
        return { ids: next, anchor: id, request: null }
      }
      const anchor = previous.anchor ?? current
      if (anchor === undefined || !visible.has(anchor)) return { ids: [id], anchor: id, request: null }
      const order = [...visible]
      const from = order.indexOf(anchor)
      const to = order.indexOf(id)
      return { ids: order.slice(Math.min(from, to), Math.max(from, to) + 1), anchor, request: null }
    })
  }, [archiving, confirming, current, ready, selectable, visible])
  const openRow = useCallback((id: SessionId): void => {
    if (confirming) return
    if (!archiving) setSelection({ ids: [], anchor: visible.has(id) ? id : undefined, request: null })
    guardedOpen(id)
  }, [archiving, confirming, guardedOpen, visible])
  const escapeTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    const view = header.current?.ownerDocument.defaultView
    return () => { view?.clearTimeout(escapeTimer.current) }
  }, [selection, confirming, archiving])
  const onSelectionKey = useCallback((event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat
      || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || confirming || archiving) return
    const anchor = header.current
    const view = anchor?.ownerDocument.defaultView
    if (!anchor || !view || [...anchor.ownerDocument.querySelectorAll(modalSelector)].some(layer => !layer.contains(anchor))) return
    // Native event delivery can run microtasks between this listener and a later document or window handler.
    view.clearTimeout(escapeTimer.current)
    escapeTimer.current = view.setTimeout(() => {
      if (!event.defaultPrevented) setSelection(value => value === selection ? EMPTY_SELECTION : value)
    }, 0)
  }, [archiving, confirming, selection])
  const archived = useMemo(() => new Set(archivedSessionIds), [archivedSessionIds])
  const restore = archivedFilter === 'only' || (ids.length > 0 && ids.every(id => archived.has(id)))
  const toggleArchive = useCallback((): void => {
    if (!ready || archiving || confirming || ids.length === 0) return
    const captured: SessionBatchTarget[] = []
    for (const sessionId of ids) {
      const version = versions.get(sessionId)
      if (version === undefined) return
      captured.push({ sessionId, version })
    }
    void (restore ? unarchiveSessions : archiveSessions)(captured).finally(clearSelection)
  }, [archiveSessions, archiving, clearSelection, confirming, ids, ready, restore, unarchiveSessions, versions])
  const requestDelete = useCallback((): void => {
    if (!ready || !canDelete || archiving || confirming || ids.length === 0) return
    const captured: SessionDeleteConfirmRequest[] = []
    for (const sessionId of ids) {
      const version = versions.get(sessionId)
      const expectedLifecycle = list.byId[sessionId]?.lifecycle
      if (version === undefined || expectedLifecycle === undefined) return
      captured.push({ sessionId, version, expectedLifecycle, displayTitle: list.byId[sessionId]?.title?.trim() ?? '' })
    }
    setSelection({ ids, anchor: undefined, request: captured })
  }, [archiving, canDelete, confirming, ids, list.byId, ready, versions])
  const closeDelete = useCallback((): void => {
    if (batch?.pending) return
    if (batch) dismissDeleteBatch(batch)
    setSelection({ ids, anchor: undefined, request: null })
  }, [batch, dismissDeleteBatch, ids])
  const confirmDelete = useCallback((): void => {
    if (!ready || !canDelete || batch?.pending || targets.length === 0) return
    void deleteSessions(targets, batch)
    clearSelection()
  }, [batch, canDelete, clearSelection, deleteSessions, ready, targets])
  const wasConfirming = useRef(false)
  useEffect(() => {
    const closed = wasConfirming.current && !confirming
    wasConfirming.current = confirming
    // The previous trigger can still be disabled when the modal's own cleanup runs.
    const button = deleteButton.current ?? searchButton.current
    if (!closed || !button || button.closest('[inert], [hidden]') || isBehindModal(button)) return
    const doc = button.ownerDocument
    if (doc.activeElement !== doc.body || [...doc.querySelectorAll(modalSelector)].some(layer => !layer.contains(button))) return
    if (searchExpanded && wide) focusSearch()
    else button.focus({ preventScroll: true })
  }, [confirming, focusSearch, searchExpanded, wide])

  const openSearchResult = useCallback((sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    clearSelection()
    setRevealSessionId(sessionId)
    setQuery('')
    changeSearchExpanded(false)
    open(sessionId)
  }, [archivedSessionIds, changeSearchExpanded, clearSelection, notifyArchivedNotOpenable, open])
  const acknowledgeSessionReveal = useCallback((sessionId: SessionId): void => {
    setRevealSessionId(current => current === sessionId ? undefined : current)
  }, [])
  useEffect(() => {
    if (normalizedQuery !== '') setRevealSessionId(undefined)
  }, [normalizedQuery])

  // Search takes focus once per opening or shortcut request, including after a hidden sidebar opens for it.
  // Reopening a drawer whose search stayed expanded leaves focus where the drawer puts it.
  const searchFocusPending = useRef(false)
  useEffect(() => {
    searchFocusPending.current = searchExpanded
  }, [searchExpanded])
  useEffect(() => {
    if (shortcutState.searchRequest === 0) return
    closeAddWorkspace()
    if (!wide || searchInput.current?.closest('[inert]')) {
      searchFocusPending.current = true
      expandSidebar()
    } else focusSearch()
  }, [shortcutState.searchRequest, focusSearch])

  useEffect(() => {
    if (!wide || collapsed || !searchExpanded || !searchFocusPending.current) return
    searchFocusPending.current = false
    focusSearch()
  }, [wide, collapsed, searchExpanded, focusSearch])

  // A rail click can mount this listener during its bubble phase. Capture starts
  // with the next click, so only a subsequent outside gesture dismisses search.
  useEffect(() => {
    if (!wide || !searchExpanded) return
    const onClick = (event: MouseEvent): void => {
      if (searchRoot.current?.contains(event.target as Node) === true) return
      searchInput.current?.blur()
      if (normalizedQuery !== '') return
      changeSearchExpanded(false)
    }
    document.addEventListener('click', onClick, true)
    return () => { document.removeEventListener('click', onClick, true) }
  }, [normalizedQuery, wide, searchExpanded, changeSearchExpanded])

  const archivedSearch = ARCHIVED_SEARCH[archivedFilter]
  // The Host filters archived Sessions when the search starts, so a changed archive set searches again unless
  // archived Sessions are included either way.
  const searchedArchive = archivedSearch === 'include' ? undefined : archivedSessionIds
  const scope = useMemo(() => ({ normalizedQuery, archivedSearch, searchedArchive, collapsed }),
    [normalizedQuery, archivedSearch, searchedArchive, collapsed])
  const [page, setPage] = useState<{
    scope: typeof scope
    limit: number
    before?: readonly SessionSearchItem[] | undefined
  }>({ scope, limit: searchResultLimit })
  if (page.scope !== scope) setPage({ scope, limit: searchResultLimit })
  const { before } = page
  const showMore = useCallback(() => {
    const fetch = remoteSearch.hasMore && remoteSearch.items.length <= page.limit
    setPage({ scope, limit: page.limit + searchResultLimit, before: fetch ? remoteSearch.items : before })
  }, [scope, page.limit, searchResultLimit, before, remoteSearch])
  useEffect(() => {
    if (collapsed || normalizedQuery === '') {
      setRemoteSearch({ query: '', status: 'idle', items: [], hasMore: false, complete: true })
      return
    }
    const controller = new AbortController()
    const base = { query: normalizedQuery }
    const expanded = before !== undefined
    setRemoteSearch(previous => expanded
      ? { ...previous, status: 'loading' }
      : { ...base, status: 'loading', items: [], hasMore: false, complete: true })
    // Keep earlier pages in place. Refresh only the active window while indexing catches up.
    const seen = before?.map(item => item.sessionId)
    let windowItems: readonly SessionSearchItem[] = []
    const run = async (refresh: boolean): Promise<boolean> => {
      const fresh = new Map<SessionId, SessionSearchItem>()
      const frames = searchSessions({
        ...base, archived: archivedSearch,
        ...seen ? { expanded: true, seen } : {},
        ...refresh || expanded ? { continuation: true } : {},
      }, controller.signal)
      for await (const frame of frames) {
        if (controller.signal.aborted) return true
        if (frame.type === 'matches') {
          for (const item of frame.items) fresh.set(item.sessionId, item)
          if (!refresh && !expanded) {
            setRemoteSearch({ ...base, status: 'loading', items: [...fresh.values()], hasMore: false, complete: true })
          }
        } else {
          const retained: SessionSearchItem[] = []
          for (const item of windowItems) {
            const updated = fresh.get(item.sessionId)
            if (updated) {
              retained.push(updated)
              fresh.delete(item.sessionId)
            }
          }
          windowItems = [...retained, ...fresh.values()]
          setRemoteSearch({
            ...base, status: frame.available ? 'ready' : 'unavailable', items: [...(before ?? []), ...windowItems],
            complete: frame.complete, progress: frame.progress, hasMore: frame.hasMore && windowItems.length > 0,
          })
          return frame.complete || (frame.progress !== undefined && frame.progress.state !== 'indexing')
        }
      }
      return true
    }
    let timer = 0
    // An incomplete search repeats only once the synced pauses arrive, which reruns this effect.
    const retry = searchRetryMs === undefined || searchRetryMaxMs === undefined
      ? undefined
      : { delay: Math.min(searchRetryMs, searchRetryMaxMs), max: searchRetryMaxMs }
    const schedule = (refresh: boolean, delay: number): void => {
      timer = window.setTimeout(() => {
        run(refresh).then((complete) => {
          if (complete || controller.signal.aborted || retry === undefined) return
          schedule(true, retry.delay)
          retry.delay = Math.min(retry.delay * 2, retry.max)
        }, () => {
          if (controller.signal.aborted) return
          setRemoteSearch(previous => ({
            ...previous, status: 'error', complete: true, hasMore: false,
          }))
        })
      }, delay)
    }
    schedule(false, expanded ? 0 : SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [collapsed, normalizedQuery, archivedSearch, searchedArchive, before, searchSessions,
    searchRetryMs, searchRetryMaxMs])
  // The search results' restore button; the row actions own the rest of the
  // Session verbs as slot entries.
  const onSessionUnarchive = useCallback((sessionId: SessionNode['id']) => {
    unarchiveSession(sessionId).catch((reason: unknown) => {
      console.warn('session unarchive rejected:', reason)
    })
  }, [unarchiveSession])
  const pickOrder = useCallback((mode: SessionOrderBy): void => {
    actions.setOrderBy(mode, activeSessionOrders)
  }, [actions, activeSessionOrders])
  const renderDirectoryFlow = useCallback(
    (owner: DirectoryFlowOwnerProps) => renderSlot('sidebar.workspaces.directoryFlow', owner),
    [renderSlot],
  )
  const pickWorkspace = useCallback((workspaceId: WorkspaceId): void => {
    closeAddWorkspace()
    startSession(workspaceId, { clearPreviousDraft: false })
  }, [closeAddWorkspace, startSession])
  const closePicker = useCallback((): void => { closeAddWorkspace() }, [closeAddWorkspace])
  return (
    <div className={clsx(css.root, !wide && css.rail)}>
      <div ref={header} className={clsx(css.sectionHeader, wide && searchSpacingMotionEnabled && css.searchSpacingMotion)} data-sidebar-workspace-header="">
        {ids.length > 0 && (
          <div className={css.bulkBar} role="toolbar" aria-label={t('selection.aria')}>
            <span className={css.bulkCount} aria-live="polite">
              {t(ids.length === 1 ? 'selection.count.one' : 'selection.count.other', { n: ids.length })}
            </span>
            <BulkButton
              ids={ids} useBulkAccess={useBulkAccess}
              action={restore ? 'workspace/unarchiveSession' : 'workspace/archiveSession'}
              label={t(restore ? 'actions.unarchive' : 'actions.archive')}
              disabled={!ready || archiving || confirming} onClick={toggleArchive}
            />
            {canDelete && (!ready || ids.every(id => list.byId[id]?.lifecycle !== undefined)) && (
              <BulkButton
                ids={ids} buttonRef={deleteButton} useBulkAccess={useBulkAccess} action="session/delete"
                label={t('selection.delete')} disabled={!ready || archiving || confirming} onClick={requestDelete}
              />
            )}
            <button
              type="button" className={css.clearButton} aria-label={t('selection.clear')}
              disabled={archiving || confirming} onClick={clearSelection}
            >
              <IconCloseFillRegular />
            </button>
          </div>
        )}
        {ids.length === 0 && (
          <>
            {wide && (
              <span className={clsx(css.sectionLabel, css.wide, searchExpanded && css.sectionLabelHidden)}>
                {groupBy === 'flat' ? t('section.sessions') : t('section.workspaces')}
              </span>
            )}
            {wide && (
              <div className={clsx(css.searchSlot, searchExpanded && css.searchSlotExpanded)}>
                <div
                  ref={searchRoot}
                  className={clsx(css.search, searchExpanded && css.searchExpanded)}
                  onClick={() => {
                    closeAddWorkspace()
                    changeSearchExpanded(true)
                    focusSearch()
                  }}
                >
                  <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys} side="bottom" delayMs={500} disabled={searchExpanded} portal>
                    <button
                      ref={searchButton}
                      type="button"
                      className={css.searchButton}
                      aria-label={t('search.sessions.aria')}
                      aria-keyshortcuts={searchShortcut?.aria}
                      aria-expanded={searchExpanded}
                      onClick={() => {
                        requestSearch()
                      }}
                    >
                      <IconSearchOutlineRegular size={searchExpanded ? 11 : 14} />
                    </button>
                  </Tooltip>
                  <input
                    ref={searchInput}
                    className={css.searchInput}
                    type="text"
                    placeholder={t('search.placeholder')}
                    maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                    value={query}
                    tabIndex={searchExpanded ? 0 : -1}
                    onChange={(e) => { setQuery(sanitizeSearchQuery(e.target.value)) }}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return
                      setQuery('')
                      changeSearchExpanded(false)
                    }}
                  />
                  {searchExpanded && (
                    <button
                      type="button"
                      className={css.clearButton}
                      aria-label={t('search.clear')}
                      onClick={(e) => {
                        e.stopPropagation()
                        setQuery('')
                        changeSearchExpanded(false)
                      }}
                    >
                      <IconCloseFillRegular />
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>
              {wide && (
                <ViewOptionsMenu
                  groupBy={groupBy}
                  orderBy={orderBy}
                  archivedFilter={archivedFilter}
                  onGroupPick={actions.setGroupBy}
                  onOrderPick={pickOrder}
                  onArchivedFilterPick={actions.setArchivedFilter}
                  t={t}
                />
              )}
              {/* Adding is the button's one action, so a composition with no
                  picking affordance has nothing to offer here: the region hides the
                  button rather than leaving a dead one in the header. */}
              {directoryFlowAvailable && (
                <Tooltip label={t('workspace.add')} shortcutKeys={addShortcut?.keys} side="bottom" delayMs={500} portal>
                  <button
                    ref={wsPlusRef}
                    type="button"
                    className={css.iconButton}
                    aria-label={t('workspace.add')}
                    aria-keyshortcuts={addShortcut?.aria}
                    onClick={() => {
                      requestAddWorkspace()
                    }}
                  >
                    <IconProjectAddOutlineRegular size={wide ? 16 : 18} />
                  </button>
                </Tooltip>
              )}
            </div>
            {/* Actions other packages register, in a cluster of their own that exists only while one is registered. It
                animates its width with the cluster before it, so it is told how many buttons it holds. */}
            {headerActions > 0 && (
              <div
                className={clsx(css.headerActions, css.headerActionList, searchExpanded && css.headerActionsHidden)}
                style={{ '--workspace-header-action-count': headerActions } as CSSProperties}
              >
                {renderSlot('sidebar.workspaces.header.action', { busy: shortcutState.directoryBusy, addWorkspace })}
              </div>
            )}
          </>
        )}
        {/* Add flow + its error dialog (same package — direct composition). */}
        <WorkspacePickFlow
          t={t}
          open={wsPickerOpen}
          anchorRef={wsPlusRef}
          useWorkspaces={useWorkspaces}
          createWorkspace={createWorkspace}
          useDirectoryFlow={useDirectoryFlow}
          renderDirectoryFlow={renderDirectoryFlow}
          addOnly
          ref={pickFlow}
          onBusyChange={setDirectoryBusy}
          side="right"
          onPick={pickWorkspace}
          onClose={closePicker}
        />
      </div>

      {/* The collapsed rail keeps search as its own 36px control. */}
      {!wide && <div className={css.search}>
        <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys} portal>
          <button
            ref={searchButton}
            type="button"
            className={css.searchButton}
            aria-label={t('search.sessions.aria')}
            aria-keyshortcuts={searchShortcut?.aria}
            onClick={() => {
              requestSearch()
            }}
          >
            <IconSearchOutlineRegular size={18} />
          </button>
        </Tooltip>
      </div>}

      {/* Always-mounted seat keeps the region's flex slot while the list
          itself is wide-only. */}
      <div
        ref={wide ? bindScrollerRef : undefined}
        className={clsx(css.listArea, collapsed && css.collapsing)}
        data-sidebar-list-area=""
      >
        {wide && normalizedQuery !== '' && (
          <SearchResults
            currentId={current}
            useSessionAccess={useSessionAccess}
            list={list}
            statuses={statuses}
            open={openSearchResult}
            onUnarchive={onSessionUnarchive}
            workspaces={workspaces}
            archivedSessionIds={archivedSessionIds}
            archivedFilter={archivedFilter}
            query={normalizedQuery}
            remote={remoteSearch}
            resultLimit={page.limit}
            showMore={showMore}
            renderSlot={renderSlot}
            home={home}
            t={t}
          />
        )}
        {wide && normalizedQuery === '' && (groupBy === 'flat'
          ? (
            <FlatList
              useSessionAccess={useSessionAccess}
              list={list}
              sessionIds={orderedFlatSessionIds}
              rows={flatRows}
              rowState={rowState}
              onLeaveArchivedOnly={leaveArchivedOnly}
              workspaceReady={workspaceReady}
              animationResetKey={`${groupBy}/${orderBy}/${archivedFilter}`}
              open={openRow}
              current={current}
              selectedIds={selectedIds}
              onSelectionClick={onSelectionClick}
              onSessionRenameRequest={requestSessionRename}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              setSessionOrder={saveSessionOrder}
              revealSessionId={revealSessionId}
              onSessionRevealed={acknowledgeSessionReveal}
              home={home}
              t={t}
            />
          )
          : (
            <SessionTree
              useSessionAccess={useSessionAccess}
              useWorkspaceAccess={useWorkspaceAccess}
              list={list}
              shortcuts={shortcuts}
              onSessionRenameRequest={requestSessionRename}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              workspaces={orderedWorkspaces}
              ungroupedSessionIds={orderedUngroupedSessionIds}
              workspaceReady={workspaceReady}
              projection={projection}
              animationResetKey={`${groupBy}/${orderBy}/${archivedFilter}`}
              setGroupExpanded={actions.setGroupExpanded}
              setSessionOrder={saveSessionOrder}
              rowState={rowState}
              onLeaveArchivedOnly={leaveArchivedOnly}
              startSession={startSession}
              open={openRow}
              current={current}
              selectedIds={selectedIds}
              onSelectionClick={onSelectionClick}
              insertWorkspaceBefore={insertWorkspaceBefore}
              revealSessionId={revealSessionId}
              onSessionRevealed={acknowledgeSessionReveal}
              home={home}
              t={t}
            />
          ))}
      </div>

      {(ids.length > 0 || selection.anchor !== undefined) && <Portal onKeyDown={onSelectionKey} />}
      {confirming && (
        <BulkDeleteSessionsDialog
          enabled={ready && canDelete} useBulkAccess={useBulkAccess} targets={targets}
          batch={batch} onClose={closeDelete} onConfirm={confirmDelete} t={t}
        />
      )}
      {workspaceActionRequest !== null && <WorkspaceDialogs key={`${workspaceActionRequest.action}/${workspaceActionRequest.workspaceId}`}
        request={workspaceActionRequest} workspaces={workspaces} deleteWorkspace={deleteWorkspace}
        settleWorkspaceAction={settleWorkspaceAction} t={t} />}
    </div>
  )
}
