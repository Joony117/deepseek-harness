/** Desktop startup permissions, renderer request filtering, and WebRTC/proxy sinkhole lockdown. */
import type { App, ProxyConfig, Session } from 'electron'
import {
  isLocalOnlyEnabled,
  isUrlDestinationAllowed,
  localOnlyHostResolverRules,
  localOnlyProxyBypassRules,
  resolveProcessLocalOnlyPolicy,
  type LocalOnlyPolicy,
} from '@deepseek-ai/dsh-http-proxy'
import { SCHEME } from './ipc.ts'

const LOCAL_ONLY_SINKHOLE_PROXY = 'http=127.0.0.1:0;https=127.0.0.1:0;socks=127.0.0.1:0'

function optedIn(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

/**
 * Require separate permission for remote mandatory-update decisions.
 * @param env Desktop launch environment.
 * @returns Whether Desktop may contact the mandatory-update service.
 */
export function desktopRemotePolicyEnabled(env: NodeJS.ProcessEnv): boolean {
  return !isLocalOnlyEnabled(env) && optedIn(env.DSH_DESKTOP_ALLOW_REMOTE_POLICY)
}

/**
 * Check permission before creating the release-feed schedule.
 * @param env Desktop launch environment.
 * @returns Whether Desktop may poll the release feed without a user action.
 */
export function desktopAutoUpdateEnabled(env: NodeJS.ProcessEnv): boolean {
  return !isLocalOnlyEnabled(env) && optedIn(env.DSH_DESKTOP_AUTO_UPDATE)
}

function allowedRequest(value: string, policy: LocalOnlyPolicy): boolean {
  const url = URL.parse(value)
  if (url === null) return false
  if (['file:', 'data:', 'blob:', 'devtools:', 'chrome-extension:'].includes(url.protocol)) return true
  // Desktop's own protocol serves bundled documents and the private local Host.
  if (url.protocol === `${SCHEME}:`) return url.host === 'app' || url.host === 'shell'
  return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && isUrlDestinationAllowed(url, policy)
}

/**
 * Build Chromium `session.setProxy` rules that route all non-loopback, non-allowlisted traffic
 * (including WebRTC TURN-over-TCP and WebTransport UDP) into an unbindable local sinkhole.
 * @param policy Resolved local-only policy with explicit allowlisted hosts.
 * @returns Electron `ProxyConfig` for `session.setProxy`.
 */
export function desktopLocalOnlyProxyConfig(policy: LocalOnlyPolicy): ProxyConfig {
  return {
    mode: 'fixed_servers',
    proxyRules: LOCAL_ONLY_SINKHOLE_PROXY,
    proxyBypassRules: localOnlyProxyBypassRules(policy),
  }
}

/**
 * Block non-loopback, non-allowlisted DNS lookups (including `<link rel="dns-prefetch">` and `wpad`)
 * in Chromium before `app.whenReady()` when local-only mode is active.
 * @param commandLine Electron `app.commandLine` handle.
 * @param env Desktop launch environment.
 */
export function applyDesktopHostResolverPrivacy(
  commandLine: { appendSwitch(switchName: string, value?: string): void },
  env: NodeJS.ProcessEnv,
): void {
  const policy = resolveProcessLocalOnlyPolicy(env)
  if (!policy.enabled) return
  commandLine.appendSwitch('host-resolver-rules', localOnlyHostResolverRules(policy))
}

/**
 * Disable direct non-proxied WebRTC UDP on every Electron `WebContents` created under local-only mode.
 * Electron exposes `setWebRTCIPHandlingPolicy` on `WebContents`, not `Session`.
 * @param desktopApp Electron `app` event emitter.
 * @param env Desktop launch environment.
 */
export function installDesktopWebContentsPrivacy(
  desktopApp: Pick<App, 'on'>,
  env: NodeJS.ProcessEnv,
): void {
  if (!isLocalOnlyEnabled(env)) return
  desktopApp.on('web-contents-created', (_event, contents) => {
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  })
}

/**
 * Limit renderer HTTP/WS, WebRTC, and WebTransport traffic before the first window loads a document.
 * @param session Default Electron session, whose request filter and proxy config belong to Desktop.
 * @param env Desktop launch environment with optional destination exceptions.
 */
export async function installDesktopEgressGuard(session: Session, env: NodeJS.ProcessEnv): Promise<void> {
  const policy = resolveProcessLocalOnlyPolicy(env)
  if (!policy.enabled) return
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !allowedRequest(details.url, policy) })
  })
  await session.setProxy(desktopLocalOnlyProxyConfig(policy))
}
