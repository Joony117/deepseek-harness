/** User-initiated questionnaire links carry no account, environment or device context. */
import type { ContactConfig } from '../contact-config.ts'

/**
 * Remove identifying form fields before opening the external questionnaire.
 * @param config - Configured HTTPS destination, which may contain legacy prefill options.
 * @returns A link with form options preserved and identifying context removed.
 */
export function contactUrl(config: ContactConfig): string {
  const url = new URL(config.contactFormUrl)
  url.username = ''
  url.password = ''
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    const field = key.toLowerCase().replace(/[-_.\s]/gu, '')
    if (/^(?:prefill|hide|uid$|user|account|source$|device|hardware|machine)/u.test(field)
      || /^(?:app(?:arch|version|locale)|harnessversion|os$|osversion|platform|arch)/u.test(field)
      || /^(?:cpu|gpu|ram|memory|totalmemory|screen|resolution|pixelratio)/u.test(field)) {
      url.searchParams.delete(key)
    }
  }
  return url.href
}
