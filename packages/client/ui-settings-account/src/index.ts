/** Host configuration for the account settings client. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import { isLocalOnlyEnabled, parseAllowHostEntries } from '@deepseek-ai/dsh-http-proxy'
import { type ContactConfig, CONTACT_CONFIG_GLOBAL, REMOTE_AVATARS_GLOBAL } from './contact-config.ts'
import { Config } from './config.ts'

export { Config }

/**
 * Publish public questionnaire options before browser plugins activate.
 * @param ctx - Host context collecting page initialization data.
 * @param config - validated deployment options.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], (scope) => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber))
  })
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: CONTACT_CONFIG_GLOBAL, value: {
      contactFormUrl: config.contactFormUrl, contactSource: config.contactSource,
    } satisfies ContactConfig })
    if (!isLocalOnlyEnabled()) {
      table.push({ kind: 'global', name: REMOTE_AVATARS_GLOBAL, value: true })
      return
    }
    // Only publish host patterns and valid port restrictions, never raw environment values or URLs.
    const hosts = parseAllowHostEntries().filter(({ host, port }) =>
      /^(?:(?:\*\.)?[a-z0-9.-]+|[a-f0-9:]+)$/u.test(host)
      && (port === undefined || (/^[1-9]\d{0,4}$/u.test(port) && Number(port) <= 65535)))
    if (hosts.length > 0) table.push({ kind: 'global', name: REMOTE_AVATARS_GLOBAL, value: hosts })
  })
}
