import type { Message } from './contracts'

// How a message's sender is unsubscribed from, read from its List-Unsubscribe header (RFC 2369)
// and List-Unsubscribe-Post (RFC 8058); main acts on it (src/main/mail/unsubscribe.ts) and the
// reader shows Unsubscribe only when there is a way.
//   - `oneClick`: an https link and List-Unsubscribe-Post "List-Unsubscribe=One-Click".
//   - `mailto`: otherwise a mailto: link, opened as a new message for the user to send.
//   - `browser`: otherwise an http(s) link, opened in the browser.
export type Unsubscribe =
  | { kind: 'oneClick'; url: string }
  | { kind: 'mailto'; url: string }
  | { kind: 'browser'; url: string }

// The links a List-Unsubscribe header names, in its order: each <URI>, comma-separated.
export function unsubscribeLinks(header: string): string[] {
  const links: string[] = []
  for (const match of header.matchAll(/<\s*([^<>\s]+)\s*>/g)) {
    const value = match[1]!
    try {
      const url = new URL(value)
      if (['https:', 'http:', 'mailto:'].includes(url.protocol) && !url.username && !url.password && value.length <= 2000)
        links.push(url.href)
    } catch {
      /* Not a link Volplane would act on. */
    }
    if (links.length >= 10) break
  }
  return links
}
export function unsubscribeMethod(message: Pick<Message, 'unsubscribe'>): Unsubscribe | null {
  if (!message.unsubscribe) return null
  const links = unsubscribeLinks(message.unsubscribe.list)
  const secure = links.find((link) => link.startsWith('https:'))
  const oneClick = /^\s*List-Unsubscribe\s*=\s*One-Click\s*$/i.test(message.unsubscribe.post ?? '')
  if (secure && oneClick) return { kind: 'oneClick', url: secure }
  const mail = links.find((link) => link.startsWith('mailto:'))
  if (mail) return { kind: 'mailto', url: mail }
  const web = secure ?? links.find((link) => link.startsWith('http:'))
  return web ? { kind: 'browser', url: web } : null
}
