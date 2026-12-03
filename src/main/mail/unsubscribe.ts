import { fetchVetted, Refused, type FetchOptions } from './remote-images'
export { unsubscribeMethod, unsubscribeLinks, type Unsubscribe } from '../../shared/unsubscribe'

// Unsubscribing, on the user's click on Unsubscribe only (never on its own, never by Volplane AI),
// as the message's headers say (src/shared/unsubscribe.ts). One-click is main's: it posts
// "List-Unsubscribe=One-Click" over the remote images' vetted path (public addresses only, no
// cookies, referrer or credentials, a generic User-Agent, timeouts, at most three redirects each
// checked again and each https: the link and the recipient it names never go out in plain text)
// and reads nothing of the answer but its status. A mailto: opens a new message for
// the user to send; any other link opens in the browser.

const POST_BODY = Buffer.from('List-Unsubscribe=One-Click')
const POST_TIMEOUT = 20_000
// Resolves once the sender answered with success; throws Refused when it didn't (`retry` when it
// may work later: no answer, 429, a server error).
export async function oneClick(url: string, signal: AbortSignal, options: FetchOptions = {}) {
  if (!url.startsWith('https:')) throw new Refused(false)
  await fetchVetted(url, signal, 0, { imageTimeout: POST_TIMEOUT, ...options }, {
    method: 'POST',
    body: POST_BODY,
    type: 'application/x-www-form-urlencoded',
    accept: '*/*',
    discard: true,
    secure: true
  })
}
