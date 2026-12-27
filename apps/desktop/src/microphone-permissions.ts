/** Electron permission policy for the primary application window. */
import { systemPreferences, type Session, type WebContents } from 'electron'

const APPLICATION_ORIGIN = 'dsh-app://app'

function applicationFrame(url: string): boolean {
  try {
    const parsed = new URL(url)
    // Node reports a null origin for custom schemes. Include the port in the authority check.
    return `${parsed.protocol}//${parsed.host}` === APPLICATION_ORIGIN
      && parsed.username === '' && parsed.password === ''
  } catch (_error) { return false }
}

/**
 * Allow only audio capture and sanitized clipboard writes from the primary
 * window's `dsh-app://app` main frame. On macOS, microphone checks require
 * an existing grant and microphone requests wait for the system decision.
 * @param session - application's browser session.
 * @param primary - current primary window contents, absent while no window is open.
 */
export function installMicrophonePermissions(session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>, primary: () => WebContents | undefined): void {
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (contents == null || contents !== primary() || !details.isMainFrame || origin !== APPLICATION_ORIGIN) return false
    if (permission !== 'media') return permission === 'clipboard-sanitized-write'
    return details.mediaType === 'audio'
      && (process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('microphone') === 'granted')
  })
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (contents !== primary() || !details.isMainFrame || !applicationFrame(details.requestingUrl)) { callback(false); return }
    if (permission !== 'media') { callback(permission === 'clipboard-sanitized-write'); return }
    const allowed = 'mediaTypes' in details && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
    if (!allowed) { callback(false); return }
    if (process.platform !== 'darwin') { callback(true); return }
    void systemPreferences.askForMediaAccess('microphone').then(callback, () => { callback(false) })
  })
}
