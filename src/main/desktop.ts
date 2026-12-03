import { execFile } from 'node:child_process'
import { app, BrowserWindow, dialog, Notification, session, shell } from 'electron'
import sanitizeHtml from 'sanitize-html'
import { z } from 'zod'
import type { MailRepository } from '../data/repository'
import { Settings, DEFAULT_SETTINGS } from '../shared/settings'
import type { Message } from '../shared/contracts'
import { AppError } from './errors'
import { runFile } from './own-session'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemporary, saveMarked, temporaryFolder } from './mail/attachments'
import { heavyForParser, htmlText } from './mail/html-tags'
import { svgWithinBudget } from './mail/svg'
import { IMAGE_BYTES, MESSAGE_BYTES, messageImages, trackerUrl, type ImageCache } from './mail/remote-images'
import { REMOTE_IMAGE_COUNT, remoteImageUrl, srcsetCandidate } from '../shared/remote-images'
import { onWindows, thisDevice } from '../shared/platform'
import { codePageCharset, legacyCharset } from './ai/tools'

const Seen = z.object({ since: z.number(), ids: z.array(z.string()).max(500) }).strict()
type Notifier = (message: { title: string; body: string; open: () => void }) => boolean

// Shown notifications stay referenced until dismissed so their click handlers survive GC.
const live = new Set<Notification>()
const electronNotifier: Notifier = ({ title, body, open }) => {
  if (!Notification.isSupported()) return false
  const notification = new Notification({ title, body, silent: false })
  // macOS may never report close for banners left in Notification Center; keep the newest only.
  if (live.size >= 50) live.delete(live.values().next().value!)
  live.add(notification)
  notification.on('click', () => {
    live.delete(notification)
    open()
  })
  notification.on('close', () => live.delete(notification))
  notification.show()
  return true
}

// The mail cache is encrypted at rest only by FileVault (docs/agents/mail-invariants.md, Storage).
// fdesetup reports it without privileges; output it can't place reads as unknown, which shows
// nothing.
export function fileVaultState(output: string): 'on' | 'off' | 'unknown' {
  if (/Decryption in progress|FileVault is Off/i.test(output)) return 'off'
  if (/Encryption in progress|FileVault is On/i.test(output)) return 'on'
  return 'unknown'
}
const FILEVAULT_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?FileVault'

// The name a notification shows, from the start of the From (a name is short; an unbounded one
// full of "<" would cost its square to read).
function sender(from: string) {
  const start = from.slice(0, 1000)
  return start.replace(/<[^>]*>/g, '').replace(/"/g, '').trim() || start
}

// Whether Volplane starts at login as the system will do it. On Windows an entry the user turned
// off in Startup apps stays registered, so only executableWillLaunchAtLogin tells; registering it
// again turns it back on.
function opensAtLogin() {
  const settings = app.getLoginItemSettings()
  return onWindows() ? !!settings.executableWillLaunchAtLogin : settings.openAtLogin
}

// Owns OS-facing conveniences: settings, new-mail notifications, Dock badge and printing.
export class Desktop {
  constructor(
    private repo: MailRepository,
    private openThread: (accountId: string, threadId: string) => void,
    private notify: Notifier = electronNotifier,
    private setBadge: (count: number) => void = (count) => app.dock?.setBadge(count ? String(count) : '')
  ) {}
  // Told after every save, whichever window or menu made it.
  settingsChanged: (value: Settings) => void = () => {}
  // Whether Quit is past saving (index.ts): no window may be made while Electron shuts down.
  closing: () => boolean = () => false
  // The saved settings alone, for what runs with every sync step and never reads Open at login:
  // asking the system for the login item each time would be a system call per status change.
  private stored(): Settings {
    return this.repo.setting('settings', (value) => Settings.parse(value), DEFAULT_SETTINGS)
  }
  settings(): Settings {
    const value = this.stored()
    // The system is authoritative: the user can turn the login item off in System Settings, or
    // in Windows' Startup apps, which leaves the entry and only Windows' approval says it won't run.
    return { ...value, openAtLogin: app?.isPackaged ? opensAtLogin() : false }
  }
  saveSettings(value: Settings & { changeOpenAtLogin?: boolean }) {
    const { changeOpenAtLogin = false, ...fields } = value
    const next = Settings.parse(fields)
    const currentLogin = this.settings().openAtLogin
    if (!changeOpenAtLogin) next.openAtLogin = currentLogin
    if (changeOpenAtLogin && next.openAtLogin !== currentLogin) {
      if (!app?.isPackaged)
        throw new AppError('invalid', 'Open at login is available in the installed Volplane app.')
      app.setLoginItemSettings({ openAtLogin: next.openAtLogin })
      const actual = app.getLoginItemSettings()
      if (opensAtLogin() !== next.openAtLogin || (next.openAtLogin && actual.status === 'requires-approval'))
        throw new AppError('invalid', onWindows() ? 'Allow Volplane in Settings → Apps → Startup.' : 'Allow Volplane in System Settings → General → Login Items.')
    }
    this.repo.saveSetting('settings', next)
    const account = this.repo.account()
    if (account) this.badge(account.id)
    const saved = this.settings()
    this.settingsChanged(saved)
    return saved
  }
  // The code page this computer's older programs write text in, for a text attachment that declares
  // no charset. On Windows that is the system's ANSI code page, which the system locale sets apart
  // from the user's formats and language (an English Windows in Turkey writes 1254), so it is read
  // from the registry (reg.exe, no shell); elsewhere, or when Windows says UTF-8 or can't be read,
  // it follows the system locale (`legacyCharset`).
  static legacyText() {
    const fallback = legacyCharset(app.getSystemLocale(), app.getLocaleCountryCode())
    if (!onWindows()) return Promise.resolve(fallback)
    const reg = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
    return new Promise<string>((resolve) =>
      execFile(reg, ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'], { timeout: 3000, windowsHide: true }, (error, stdout) =>
        resolve((!error && codePageCharset(/\bACP\s+REG_SZ\s+(\d+)/.exec(String(stdout))?.[1])) || fallback)
      )
    )
  }
  // Windows: Volplane encrypts its own mail cache there (cache-key.ts), so there is no disk notice.
  diskEncryption() {
    if (onWindows()) return Promise.resolve({ state: 'unknown' as const })
    return new Promise<{ state: 'on' | 'off' | 'unknown' }>((resolve) =>
      runFile('/usr/bin/fdesetup', ['status'], { timeout: 3000 }, (error, stdout) =>
        resolve({ state: error ? 'unknown' : fileVaultState(String(stdout)) })
      )
    )
  }
  async openFileVault() {
    await shell.openExternal(FILEVAULT_SETTINGS)
    return null
  }
  // macOS gives no permission query; a real test notification reports whether it was shown.
  testNotification() {
    if (!Notification.isSupported())
      return Promise.resolve({ shown: false, error: `Notifications are not supported on ${thisDevice()}.` })
    return new Promise<{ shown: boolean; error: string | null }>((resolve) => {
      const notification = new Notification({ title: 'Volplane', body: 'Test notification', silent: true })
      live.add(notification)
      const done = () => live.delete(notification)
      const blocked = setTimeout(() => {
        done()
        resolve({
          shown: false,
          error: onWindows()
            ? 'Windows did not show it. Allow Volplane in Settings › System › Notifications.'
            : 'macOS did not show it. Allow Volplane in System Settings › Notifications.'
        })
      }, 4000)
      notification.on('show', () => {
        clearTimeout(blocked)
        done()
        resolve({ shown: true, error: null })
      })
      notification.on('failed', () => {
        clearTimeout(blocked)
        done()
        resolve({
          shown: false,
          error: onWindows()
            ? 'Windows refused it. Allow Volplane in Settings › System › Notifications.'
            : 'macOS refused it. Allow Volplane in System Settings › Notifications.'
        })
      })
      notification.show()
    })
  }
  badge(_accountId: string) {
    const settings = this.stored()
    const unread = this.repo.accounts().reduce((sum, account) => sum + this.repo.inboxCounts(account.id).unread, 0)
    this.badgeTo(settings.badge ? unread : 0)
  }
  // The badge is redrawn only when its count changes (it is asked for after every sync step).
  private badged: number | null = null
  private badgeTo(count: number) {
    if (count === this.badged) return
    this.badged = count
    this.setBadge(count)
  }
  // Call after every completed sync. Each unread inbox message alerts at most once: IDs already
  // seen are remembered, and the first sync for an account only records what is already there.
  // A day of look-back catches mail whose Gmail date is older than mail already seen.
  synced(accountId: string, self: string) {
    this.badge(accountId)
    const key = `notified:${accountId}`
    const seen = this.repo.setting(key, (value) => Seen.parse(value), null)
    const since = seen ? seen.since - 86400000 : -1
    const unread = this.repo.unreadInboxSince(accountId, since)
    const known = new Set(seen?.ids ?? [])
    const fresh = unread.filter(
      (message) => !known.has(message.id) && !message.from.toLowerCase().includes(self.toLowerCase())
    )
    this.repo.saveSetting(key, {
      since: Math.max(seen?.since ?? 0, ...unread.map((message) => message.date)),
      ids: [...(seen?.ids ?? []), ...unread.map((message) => message.id).filter((id) => !known.has(id))].slice(-500)
    })
    const settings = this.stored()
    if (!seen || !settings.notifications || !fresh.length) return []
    const shown = fresh.slice(0, 3)
    for (const message of shown)
      this.notify({
        title: settings.notificationPreview === 'hidden' ? 'New mail' : sender(message.from),
        body:
          settings.notificationPreview === 'full'
            ? `${message.subject}\n${(message.preview || message.text).slice(0, 140)}`
            : settings.notificationPreview === 'sender'
              ? message.subject
              : '',
        open: () => this.openThread(accountId, message.threadId)
      })
    return shown.map((message) => message.id)
  }
  // A coding task ended. Told like new mail, under the same Notifications switch.
  taskEnded(title: string, body: string, open: () => void) {
    if (!this.stored().notifications) return false
    return this.notify({ title, body, open })
  }
  clearBadge() {
    this.badgeTo(0)
  }
  async print(
    parent: BrowserWindow,
    accountId: string,
    threadId: string,
    messageIds: string[],
    pdf: boolean
  ) {
    if (!this.repo.account(accountId))
      throw new AppError('unauthorized', 'Select mail from a connected account.')
    const thread = this.repo.thread(accountId, threadId)
    const selected = thread?.messages.filter((message) => messageIds.includes(message.id)) ?? []
    if (!selected.length) throw new AppError('invalid', 'Open the messages to print first.')
    const subject = selected[0]!.subject || '(No subject)'
    // The page goes in a private file of its own (with images it outgrows a data URL), removed after.
    const directory = await temporaryFolder('print')
    if (this.closing()) {
      await removeTemporary(directory)
      throw new AppError('invalid', 'Volplane is quitting.')
    }
    const file = join(directory, 'print.html')
    // Exactly that file (Windows paths compare without case).
    const same = (path: string) => (process.platform === 'win32' ? path.toLowerCase() === file.toLowerCase() : path === file)
    const page = (url: string) => {
      try {
        return url.startsWith('file:') && same(fileURLToPath(url))
      } catch {
        return false
      }
    }
    // Own partition: the app session only admits renderer files, and this page must never fetch.
    const isolated = session.fromPartition('volplane-print')
    isolated.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: !(details.url.startsWith('data:') || page(details.url)) })
    )
    const window = new BrowserWindow({
      show: false,
      webPreferences: { javascript: false, sandbox: true, contextIsolation: true, session: isolated }
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    try {
      await chmod(directory, 0o700)
      await writeFile(file, printDocument(subject, selected, printImages(this.repo, accountId, selected)), {
        mode: 0o600,
        flag: 'wx'
      })
      await window.loadFile(file)
      if (!pdf) {
        await new Promise<void>((resolve, reject) =>
          window.webContents.print({ silent: false, printBackground: false }, (ok, reason) =>
            ok || reason === 'cancelled' ? resolve() : reject(new AppError('invalid', 'Printing failed.'))
          )
        )
        return { saved: false }
      }
      const target = await dialog.showSaveDialog(parent, {
        defaultPath: `${subject.replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ').trim().slice(0, 100) || 'Mail'}.pdf`,
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      })
      if (target.canceled || !target.filePath) return { saved: false }
      await saveMarked(target.filePath, await window.webContents.printToPDF({ pageSize: 'A4' }))
      return { saved: true }
    } finally {
      window.destroy()
      await removeTemporary(directory)
    }
  }
}

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

// The remote images of these messages that the reader already loaded, as data URLs: printing asks
// the network for nothing. Only images the cache holds because the reader showed them, never a
// tracker or one main's guard refuses, within each message's allowance (100 images, 40 MB).
export function printImages(cache: Pick<ImageCache, 'remoteImage'>, accountId: string, messages: Message[]) {
  const images = new Map<string, string>()
  for (const message of messages) {
    let count = 0,
      bytes = 0
    const bodies = [message.html, ...(message.forwarded ?? []).map((forwarded) => forwarded.html)]
    // An image a part of the message carries is the part's, never a remote copy.
    const owned = new Set(message.attachments.map((part) => remoteImageUrl(part.contentLocation)))
    // Only images the reader showed are cached; main's guard still applies.
    for (const url of messageImages(bodies).allowed) {
      if (count >= REMOTE_IMAGE_COUNT) break
      if (owned.has(url) || trackerUrl(url) || images.has(url)) continue
      const cached = cache.remoteImage(accountId, url)
      if (cached?.status !== 'loaded' || cached.bytes.length > IMAGE_BYTES || bytes + cached.bytes.length > MESSAGE_BYTES) continue
      if (cached.mimeType === 'image/svg+xml' && !svgWithinBudget(cached.bytes)) continue
      count++
      bytes += cached.bytes.length
      images.set(url, `data:${cached.mimeType};base64,${cached.bytes.toString('base64')}`)
    }
  }
  return images
}

// Mail too heavy for the sanitizer's parser (nesting thousands deep), or that it fails on anyway,
// prints as its text.
const printable = (html: string, sanitize: () => string) => {
  if (!heavyForParser(html))
    try {
      return sanitize()
    } catch {
      /* Printed as its text below. */
    }
  return `<pre>${escape(htmlText(html))}</pre>`
}
export function printDocument(subject: string, messages: Message[], images = new Map<string, string>()) {
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' })
  const body = messages
    .map((message) => {
      const content = message.html
        ? printable(message.html, () => sanitizeHtml(message.html, {
            allowedTags: [...sanitizeHtml.defaults.allowedTags.filter((tag) => tag !== 'img'), 'img'],
            allowedAttributes: {
              a: ['href'],
              td: ['colspan', 'rowspan'],
              th: ['colspan', 'rowspan'],
              img: ['src', 'alt', 'width', 'height']
            },
            allowedSchemes: ['https', 'http', 'mailto'],
            allowedSchemesByTag: { img: ['data'] },
            // The page is a local file: a link written without its scheme ("//host/x", "/x")
            // would read as a file: link in the PDF, so only a whole address stays one.
            allowProtocolRelative: false,
            // An image named as the reader names it, placed only from what it already loaded.
            transformTags: {
              a: (tagName, attribs) => {
                let whole = false
                try {
                  whole = ['http:', 'https:', 'mailto:'].includes(new URL(attribs.href ?? '').protocol)
                } catch {
                  /* No link. */
                }
                const kept: Record<string, string> = whole ? { href: attribs.href! } : {}
                return { tagName, attribs: kept }
              },
              img: (tagName, attribs) => {
                const key = remoteImageUrl(attribs.src?.trim() ? attribs.src : srcsetCandidate(attribs.srcset))
                const src = key ? images.get(key) : undefined
                const size = (value: string | undefined) => (value && /^\d{1,5}$/.test(value.trim()) ? value.trim() : undefined)
                const width = size(attribs.width),
                  height = size(attribs.height)
                return {
                  tagName,
                  attribs: {
                    ...(src ? { src } : {}),
                    alt: attribs.alt ?? '',
                    ...(width ? { width } : {}),
                    ...(height ? { height } : {})
                  }
                }
              }
            },
            exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src?.startsWith('data:image/')
          }))
        : message.partial
          ? `<pre>${escape(message.preview ?? '')}</pre><p><em>Only the preview of this message is downloaded.</em></p>`
          : `<pre>${escape(message.text)}</pre>`
      return `<section><dl><dt>From</dt><dd>${escape(message.from)}</dd><dt>To</dt><dd>${escape(message.to)}</dd>${message.cc ? `<dt>Cc</dt><dd>${escape(message.cc)}</dd>` : ''}<dt>Date</dt><dd>${escape(date.format(message.date))}</dd></dl>${content}</section>`
    })
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${escape(subject)}</title><style>body{font:12pt -apple-system,system-ui,sans-serif;color:#111;margin:0}h1{font-size:16pt;margin:0 0 12pt}section{border-top:1px solid #ccc;padding:10pt 0;break-inside:auto}dl{display:grid;grid-template-columns:auto 1fr;gap:2pt 8pt;font-size:10pt;color:#444;margin:0 0 8pt}dt{font-weight:600}dd{margin:0}pre{white-space:pre-wrap;font:inherit}a{color:inherit}img{max-width:100%;height:auto}</style></head><body><h1>${escape(subject)}</h1>${body}</body></html>`
}
