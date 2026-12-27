/** Confirm and submit an ordered snapshot of the selected Session rows. */
import { useCallback, useRef, useState } from 'react'
import clsx from 'clsx'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionDeleteFailure, WorkspaceBrowserProps } from '../contract/slots.ts'
import css from './WorkspaceBrowser.module.css'

/** A captured row title stays paired with its identity through partial failures. */
export interface BulkDeleteTarget {
  /** Session to delete. */
  readonly id: SessionId
  /** Row title, empty for an unnamed Session. */
  readonly title: string
}

/** Targets in the order in which the user selected them. */
export interface BulkDeleteRequest {
  /** Unchanged when membership shrinks during a deletion pass. */
  readonly sequence: number
  /** A retry contains only the previous pass's remaining failures. */
  readonly targets: readonly BulkDeleteTarget[]
}

/**
 * Track one grant per mounted guard, including changes while a dialog is open.
 * @param props - Ordered Session IDs, endpoint, access hook and button presentation.
 * @returns The action after all its targets grant access.
 */
export function BulkButton(props: Pick<WorkspaceBrowserProps, 'useSessionAccess'> & {
  ids: readonly SessionId[]
  index: number
  action: 'session/delete' | 'workspace/archiveSession' | 'workspace/unarchiveSession'
  label: string
  confirmation?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const { ids, index, action, useSessionAccess, label, disabled, onClick } = props
  const allowed = useSessionAccess(ids[index]!, action)
  const next = ids[index + 1]
  if (allowed && next !== undefined) return <BulkButton {...props} key={next} index={index + 1} />
  if (props.confirmation) {
    return (
      <Button variant="outline" className={css.deleteAction} disabled={disabled || !allowed} onClick={onClick}>
        {label}
      </Button>
    )
  }
  if (!allowed) return null
  return (
    <button
      type="button" className={clsx(css.bulkButton, action === 'session/delete' && css.bulkDeleteButton)}
      disabled={disabled} onClick={onClick}
    >
      {label}
    </button>
  )
}

const TITLE_PREVIEW = 3

/**
 * Submit each target once per confirmation and preserve failures for an explicit retry.
 * @param props - Captured rows, deletion and selection callbacks, and locale.
 * @returns The batch confirmation, including progress or per-Session diagnostics.
 */
export function BulkDeleteSessionsDialog({
  request, deleteSession, useSessionAccess, enabled, onClose, onRemaining, t,
}: Pick<WorkspaceBrowserProps, 'deleteSession' | 'useSessionAccess' | 't'> & {
  enabled: boolean
  request: BulkDeleteRequest
  onClose: () => void
  onRemaining: (failed: readonly BulkDeleteTarget[]) => void
}) {
  const pending = useRef(false)
  const [deleting, setDeleting] = useState(false)
  const [failures, setFailures] = useState<ReadonlyMap<SessionId, SessionDeleteFailure>>(new Map())
  const { targets } = request
  // Preserve the distinguishing ID when a same-named sibling succeeds or leaves the view.
  const [originalTargets] = useState(targets)
  const close = useCallback((): void => {
    if (!pending.current) onClose()
  }, [onClose])
  const confirm = useCallback(async (): Promise<void> => {
    if (!enabled || pending.current) return
    pending.current = true
    setDeleting(true)
    const errors = new Map<SessionId, SessionDeleteFailure>()
    for (const target of targets) {
      try {
        const result = await deleteSession(target.id)
        if (result !== undefined) errors.set(target.id, result)
      } catch (reason: unknown) {
        errors.set(target.id, { message: reason instanceof Error ? reason.message : String(reason) })
      }
    }
    pending.current = false
    setDeleting(false)
    setFailures(errors)
    onRemaining(targets.filter(target => errors.has(target.id)))
  }, [deleteSession, enabled, onRemaining, targets])

  const untitled = t('session.untitled')
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const target of originalTargets) {
    const title = target.title || untitled
    if (seen.has(title)) repeated.add(title)
    seen.add(title)
  }
  const labels = targets.map(({ id, title: captured }) => {
    const title = captured || untitled
    return repeated.has(title) ? `${title} (${id})` : title
  })
  const names = labels.slice(0, TITLE_PREVIEW).join(t('archive.confirm.listSeparator'))
  const more = targets.length - TITLE_PREVIEW
  const errors = targets.flatMap(({ id }, index) => {
    const error = failures.get(id)
    if (error === undefined) return []
    const reason = error.reason === undefined ? error.message : t(`delete.reason.${error.reason}`)
    return [t('bulk.delete.error', { title: labels[index]!, reason })]
  })
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t(targets.length === 1 ? 'bulk.delete.title.one' : 'bulk.delete.title.other', { n: targets.length })}
      description={t('bulk.delete.desc', { names: more > 0 ? `${names} ${t('bulk.delete.more', { n: more })}` : names })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <BulkButton
            confirmation ids={targets.map(target => target.id)} index={0}
            action="session/delete" useSessionAccess={useSessionAccess}
            label={t('bulk.delete.confirm')} disabled={!enabled || deleting} onClick={confirm}
          />
        </>
      )}
    >
      {more > 0 && (
        <ul className={css.deleteTargets}>
          {targets.slice(TITLE_PREVIEW).map(({ id }, index) => <li key={id}>{labels[index + TITLE_PREVIEW]}</li>)}
        </ul>
      )}
      {deleting && <div className={css.deleteStatus} role="status">{t('bulk.delete.pending')}</div>}
      {!deleting && errors.length > 0 && <div className={css.renameError} role="alert">{errors.join(' ')}</div>}
    </Modal>
  )
}
