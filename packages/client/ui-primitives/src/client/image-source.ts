/** Browser image URLs that do not require a request to an external origin. */

/**
 * Classify the final value assigned to an image, including owner-resolved URLs.
 * @param src - Raw source, before the browser interprets slashes and control characters.
 * @returns The source category, or undefined for unsupported or ambiguous destinations.
 */
export function imageSourceKind(src: string): 'local' | 'relative' | 'external' | undefined {
  if (!src || src.trim() !== src || /[\u0000-\u001f\u007f\\]/u.test(src) || src.startsWith('//')) return undefined
  if (/^data:image\/[a-z\d.+-]+[;,]/iu.test(src) || /^blob:.+/iu.test(src)) return 'local'
  if (!/^[a-z][a-z\d+.-]*:/iu.test(src)) return 'relative'
  if (!/^https?:\/\//iu.test(src) || !URL.canParse(src)) return undefined
  const url = new URL(src)
  if (url.username || url.password) return undefined
  const host = url.hostname.replace(/\.$/u, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]'
    || /^127(?:\.\d+){3}$/u.test(host) || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/u.test(host)) return 'local'
  return 'external'
}
