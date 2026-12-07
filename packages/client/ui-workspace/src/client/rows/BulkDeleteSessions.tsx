/**
 * Fork: the multiselect bulk delete confirmation, rendered by the workspace
 * browser while a bulk delete is pending. It mirrors the single-session
 * dialog: every target goes through the same delete hop, and nothing leaves
 * the list here — the Host's `api-session/removed` is the only removal path,
 * so a refused target keeps its row and the dialog lists why.
 */
import { useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionDeleteFailure, WorkspaceBrowserProps } from '../contract/slots.ts'
import css from './WorkspaceBrowser.module.css'

/** One bulk delete target: the session id and the title its row displays. */
export interface BulkDeleteTarget {
  id: SessionId
  title: string
}

/** The confirmed bulk delete's targets, in selection order. */
export interface BulkDeleteRequest {
  targets: readonly BulkDeleteTarget[]
}

/** Titles the description previews before the "and N more" suffix. */
const TITLE_PREVIEW = 3

/**
 * The bulk delete dialog: one confirmation for the whole selection. After a
 * partially failed pass only the refused targets remain for retry, and each
 * error names its session so the list stays readable. Refusals stay listed
 * until a retry succeeds or the operator closes the dialog.
 * @param props - The pending request, the delete hop, the close callback, and the locale seat.
 * @returns the open dialog.
 */
export function BulkDeleteSessionsDialog({ request, deleteSession, onClose, t }: {
  request: BulkDeleteRequest
  deleteSession: (sessionId: SessionId) => Promise<SessionDeleteFailure | undefined>
  onClose: () => void
  t: WorkspaceBrowserProps['t']
}) {
  const [targets, setTargets] = useState(request.targets)
  const [deleting, setDeleting] = useState(false)
  const [errors, setErrors] = useState<readonly string[]>([])
  const close = () => { if (!deleting) onClose() }
  const confirm = () => {
    setDeleting(true)
    setErrors([])
    void (async () => {
      const failed: BulkDeleteTarget[] = []
      const failures: string[] = []
      for (const target of targets) {
        try {
          const failure = await deleteSession(target.id)
          // The Host sends one generic sentence for every refusal; its code is what tells them apart.
          if (failure !== undefined) {
            const reason = failure.reason === undefined ? failure.message : t(`delete.reason.${failure.reason}`)
            failed.push(target)
            failures.push(t('bulk.delete.error', { title: target.title, reason }))
          }
        } catch (reason: unknown) {
          failed.push(target)
          failures.push(t('bulk.delete.error', { title: target.title, reason: reason instanceof Error ? reason.message : String(reason) }))
        }
      }
      setDeleting(false)
      setErrors(failures)
      setTargets(failed)
      if (failures.length === 0) onClose()
    })()
  }
  const previewTitles = targets.slice(0, TITLE_PREVIEW).map(target => target.title)
  const moreCount = targets.length - previewTitles.length
  const names = moreCount > 0
    ? `${previewTitles.join(', ')} ${t('bulk.delete.more', { n: moreCount })}`
    : previewTitles.join(', ')
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t(targets.length === 1 ? 'bulk.delete.title.one' : 'bulk.delete.title.other', { n: targets.length })}
      description={t('bulk.delete.desc', { names })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button variant="outline" className={css.deleteAction} disabled={deleting} onClick={confirm}>
            {t('bulk.delete.confirm')}
          </Button>
        </>
      )}
    >
      {deleting && <div className={css.deleteStatus} role="status">{t('bulk.delete.pending')}</div>}
      {errors.length > 0 && <div className={css.renameError} role="alert">{errors.join(' ')}</div>}
    </Modal>
  )
}
