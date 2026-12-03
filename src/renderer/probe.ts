import { foldQuote, imageSources, mailLinks, readerDocuments, readerTemplate, showsBody } from './mail-document'
import { safeHtml } from './safe-html'
import { prepareEverything } from './verdicts'

// The page of the probe window (src/main/probe.ts): it prepares a body of mail with the same code,
// in the same order, as the app's windows will, so that a body which keeps Chromium busy (or takes
// its renderer down) does so here, where main can stop it, and never in a window holding the bridge.
// Main hands the body over (`receive`), then starts the clock and asks for `probe` through
// executeJavaScript, and only learns whether it returned.
// What runs: what the reader does with a message's body (whether it shows anything, the images it
// names, the quote folded and both the folded and the whole body built and written as the frame
// shows them, without images or measured colours, in the window's theme), the links list, and the
// composer's sanitizing of it (a draft's body is asked for the same way).
prepareEverything()
let body = ''
const prepare = (html: string, dark: boolean) => {
  showsBody(html, '')
  imageSources(html)
  mailLinks(html)
  safeHtml(html)
  const fold = foldQuote(html, '')
  for (const shown of fold.folded ? [fold.html, html] : [html]) {
    readerTemplate(shown, '', dark)
    readerDocuments(shown, '', dark)
  }
}
const page = globalThis as unknown as Record<string, unknown>
page.receive = (html: string) => {
  body = html
  return true
}
page.probe = (dark: boolean) => {
  const html = body
  body = ''
  prepare(html, dark)
  return true
}
// A new window's code runs once on ordinary mail before the first body is timed, so that body's time
// isn't its compiling.
page.warm = () => {
  const rows = '<tr><td style="padding:8px;color:#333333"><b>Item</b> <a href="https://example.invalid/x">link</a></td><td>2</td></tr>'
  prepare(`<style>.a{color:#111111}</style><table>${rows.repeat(150)}</table><blockquote type="cite"><p>Quoted</p></blockquote>`, false)
  return true
}
