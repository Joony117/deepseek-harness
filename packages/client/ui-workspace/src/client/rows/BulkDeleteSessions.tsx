/** Confirm a selection or display the Workspace owner's submitted batch and diagnostics. */
import { type Ref, useMemo } from 'react'
import clsx from 'clsx'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DeleteBatch, SessionDeleteConfirmRequest, WorkspaceBrowserProps } from '../contract/slots.ts'
import type { BulkAction } from '../session-actions/bulk-access.ts'
import css from './WorkspaceBrowser.module.css'

/**
 * Read all resource grants through one keyed subscription, independent of selection size.
 * @param props - Ordered Session IDs, endpoint, access hook and button presentation.
 * @returns The action after all its targets grant access.
 */
export function BulkButton(props: Pick<WorkspaceBrowserProps, 'useBulkAccess'> & {
  ids: readonly SessionId[]
  action: BulkAction
  label: string
  buttonRef?: Ref<HTMLButtonElement>
  confirmation?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const { ids, action, useBulkAccess, label, disabled, onClick } = props
  const key = useMemo(() => JSON.stringify([action, ids]), [action, ids])
  const allowed = useBulkAccess(key)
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
      ref={props.buttonRef}
      type="button" className={clsx(css.bulkButton, action === 'session/delete' && css.bulkDeleteButton)}
      disabled={disabled} onClick={onClick}
    >
      {label}
    </button>
  )
}

const TITLE_PREVIEW = 3

/**
 * Keep the submitted names stable and report every failure, including those outside the retry set.
 * @param props - Confirmable targets, the current pass, callbacks, grants and locale.
 * @returns The batch confirmation or the remaining diagnostics.
 */
export function BulkDeleteSessionsDialog({
  targets, batch, useBulkAccess, enabled, onClose, onConfirm, t,
}: Pick<WorkspaceBrowserProps, 'useBulkAccess' | 't'> & {
  enabled: boolean
  targets: readonly SessionDeleteConfirmRequest[]
  batch: DeleteBatch | null
  onClose: () => void
  onConfirm: () => void
}) {
  const pending = batch?.pending === true
  const untitled = t('session.untitled')
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const target of batch?.original ?? targets) {
    const title = target.displayTitle || untitled
    if (seen.has(title)) repeated.add(title)
    seen.add(title)
  }
  const label = ({ sessionId, displayTitle }: SessionDeleteConfirmRequest): string => {
    const title = displayTitle || untitled
    return repeated.has(title) ? `${title} (${sessionId})` : title
  }
  const names = targets.slice(0, TITLE_PREVIEW).map(label).join(t('archive.confirm.listSeparator'))
  const more = targets.length - TITLE_PREVIEW
  const errors = batch?.targets.flatMap(target => {
    const error = batch.failures.get(target.sessionId)
    if (error === undefined) return []
    const reason = error.reason === undefined ? error.message : t(`delete.reason.${error.reason}`)
    return [<li key={target.sessionId}>{t('bulk.delete.error', { title: label(target), reason })}</li>]
  }) ?? []
  const heading = targets.length === 1 ? 'bulk.delete.title.one' : 'bulk.delete.title.other'
  const summary = more > 0 ? `${names} ${t('bulk.delete.more', { n: more })}` : names
  const actionable = targets.length > 0
  return (
    <Modal
      open
      className={css.deleteDialog!}
      contentClassName={css.deleteContent!}
      onClose={onClose}
      closeLabel={t('close')}
      title={actionable ? t(heading, { n: targets.length }) : t('delete.session')}
      description={actionable ? t('bulk.delete.desc', { names: summary }) : ''}
      footer={(
        <>
          <Button variant="outline" disabled={pending} onClick={onClose}>{t(actionable ? 'cancel' : 'close')}</Button>
          {actionable && (
            <BulkButton
              confirmation ids={targets.map(target => target.sessionId)}
              action="session/delete" useBulkAccess={useBulkAccess}
              label={t('bulk.delete.confirm')} disabled={!enabled || pending} onClick={onConfirm}
            />
          )}
        </>
      )}
    >
      {more > 0 && (
        <ul className={css.deleteTargets}>
          {targets.slice(TITLE_PREVIEW).map(target => <li key={target.sessionId}>{label(target)}</li>)}
        </ul>
      )}
      {pending && <div className={css.deleteStatus} role="status">{t('bulk.delete.pending')}</div>}
      {errors.length > 0 && <div className={css.renameError} role="alert"><ul className={css.deleteTargets}>{errors}</ul></div>}
    </Modal>
  )
}
