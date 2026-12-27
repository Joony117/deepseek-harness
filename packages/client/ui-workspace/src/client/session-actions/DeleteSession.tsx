/** Confirm one permanent deletion independently of the requesting Session row. */
import { useCallback, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionDeleteConfirmProps, SessionDeleteConfirmRequest, SessionDeleteFailure } from '../contract/slots.ts'
import css from '../rows/WorkspaceBrowser.module.css'

/**
 * Keep the dialog open across focus changes until cancellation or confirmed deletion.
 * @param props - Request source, Session access, deletion callbacks and locale.
 * @returns The pending confirmation, or nothing while idle.
 */
export function SessionDeleteConfirmDialog({
  useDeleteRequest, settleSessionDelete, deleteSession, useSessionAccess, t,
}: SessionDeleteConfirmProps) {
  const request = useDeleteRequest(pending => pending)
  if (request === null) return null
  return (
    <DeleteConfirmForm
      key={request.version}
      request={request}
      deleteSession={deleteSession}
      settleSessionDelete={settleSessionDelete}
      useSessionAccess={useSessionAccess}
      t={t}
    />
  )
}

function DeleteConfirmForm({ request, deleteSession, settleSessionDelete, useSessionAccess, t }:
Pick<SessionDeleteConfirmProps, 'deleteSession' | 'settleSessionDelete' | 'useSessionAccess' | 't'> & {
  request: SessionDeleteConfirmRequest
}) {
  const allowed = useSessionAccess(request.sessionId, 'session/delete')
  const pending = useRef(false)
  const [deleting, setDeleting] = useState(false)
  const [failure, setFailure] = useState<SessionDeleteFailure>()
  const close = useCallback((): void => {
    if (!pending.current) settleSessionDelete(request)
  }, [request, settleSessionDelete])
  const confirm = useCallback(async (): Promise<void> => {
    if (pending.current || !allowed) return
    pending.current = true
    setDeleting(true)
    setFailure(undefined)
    try {
      const result = await deleteSession(request)
      if (result === undefined) settleSessionDelete(request)
      else setFailure(result)
    } catch (reason: unknown) {
      setFailure({ message: reason instanceof Error ? reason.message : String(reason) })
    } finally {
      pending.current = false
      setDeleting(false)
    }
  }, [allowed, deleteSession, request, settleSessionDelete])
  return (
    <Modal
      open
      className={css.deleteDialog!}
      contentClassName={css.deleteContent!}
      onClose={close}
      closeLabel={t('close')}
      title={t('delete.session')}
      description={t('delete.sessionDesc', { name: request.displayTitle.trim() || t('session.untitled') })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={css.deleteAction}
            disabled={deleting || !allowed}
            onClick={confirm}
          >
            {t('delete.session')}
          </Button>
        </>
      )}
    >
      {deleting && <div role="status">{t('delete.sessionPending')}</div>}
      {failure !== undefined && (
        <div role="alert" className={css.renameError}>
          {failure.reason === undefined ? failure.message : t(`delete.reason.${failure.reason}`)}
        </div>
      )}
    </Modal>
  )
}
