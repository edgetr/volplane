import { randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AttachmentPreview } from '../../shared/contracts'
import { AppError } from '../errors'
import { ownedByUser } from '../posix'
import { runFile } from '../own-session'
import { svgWithinBudget } from './svg'

// A file saved from mail carries the quarantine flag, as a browser download does, so macOS checks
// it before it opens. Volplane marks exactly these files; the app as a whole doesn't quarantine
// what it writes, or an installed update would be flagged too and ask to be allowed again.
// Windows' counterpart is the Mark of the Web: a Zone.Identifier stream naming the Internet zone,
// which SmartScreen and Office's Protected View check. A volume without streams (FAT, exFAT)
// can't carry it, so the save fails there as it does when macOS can't set the flag.
export function quarantine(path: string, now = Date.now()) {
  const failed = () => new AppError('invalid', 'The file could not be saved safely. Try again.')
  if (process.platform === 'win32')
    return lstat(path)
      .then((info) => {
        if (!info.isFile()) throw failed()
        return writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
      })
      .catch(() => {
        throw failed()
      })
  const flag = `0081;${Math.floor(now / 1000).toString(16)};Volplane;`
  return new Promise<void>((resolve, reject) =>
    runFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', flag, path], {}, (error) =>
      error ? reject(failed()) : resolve()
    )
  )
}
// Publishes a finished, marked temporary file under a name nothing has yet. A hard link never
// replaces a file made there meanwhile. A volume without hard links (an exFAT or FAT drive, which
// macOS can still mark) gets the file made there exclusively and empty, marked, and only then
// filled, so the name never holds unmarked mail, also when Volplane ends midway. The temporary
// file is the caller's to remove.
export async function publishNew(temporary: string, path: string) {
  try {
    await link(temporary, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error
    const file = await open(path, 'wx', 0o600)
    try {
      await quarantine(path)
      await file.writeFile(await readFile(temporary))
      await file.close()
    } catch (failure) {
      await file.close().catch(() => {})
      await unlink(path).catch(() => {})
      throw failure
    }
  }
}
// Saves a file made from mail where the user chose, replacing what is there (the save panel
// already asked): written beside it, owner-only, marked as downloaded, then moved into place, so
// an unmarked file is never left at the destination.
export async function saveMarked(target: string, bytes: Uint8Array) {
  const temporary = join(dirname(target), `.volplane-${randomUUID()}.save`)
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
    await chmod(temporary, 0o600)
    await quarantine(temporary)
    await rename(temporary, target)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}
export function safeDownloadName(input: string): string {
  const clean = input
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f/\\:\u202a-\u202e\u2066-\u2069]/g, '_')
    // Nothing unseen between the name and its extension: zero-width and direction marks go, and a
    // run of spaces (which pushes the extension out of a save panel's field) is one space.
    .replace(/[\u00ad\u061c\u180e\u200b\u200e\u200f\u2060-\u2065\u206a-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|[. ]+$/g, '')
    .trim()
    .slice(0, 180)
  return !clean || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? 'attachment' : clean
}
// Attachment parts carry no reliable charset here; legacy senders still emit Windows-1252/Latin-1.
function decodeText(bytes: Buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}
export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/svg+xml'
// What image the bytes are, whatever type the part declares (senders write image/jpg,
// image/pjpeg and application/octet-stream). SVG only as declared or as its own root element; it
// is shown only as an <img>, where it runs no script and loads nothing, and only when what it
// draws is bounded (svgWithinBudget): one that isn't is no image.
export function imageType(bytes: Buffer, mimeType = ''): ImageType | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  const head = bytes.subarray(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if ((mimeType.toLowerCase() === 'image/svg+xml' || svgRoot(head)) && /<svg[\s>]/i.test(head))
    return svgWithinBudget(bytes) ? 'image/svg+xml' : null
  return null
}
// Whether text starts with an <svg> root element: after an XML declaration, comments and an SVG
// doctype, each optional, spaces between. One scan, as XML reads it: a comment ends at its first
// "-->", so no arrangement of comments costs more than the text's length.
function svgRoot(head: string) {
  let at = 0
  const starts = (prefix: string) => head.slice(at, at + prefix.length).toLowerCase() === prefix
  const past = (end: string) => {
    const found = head.indexOf(end, at)
    at = found < 0 ? -1 : found + end.length
    while (at > 0 && at < head.length && /\s/.test(head[at]!)) at++
    return at > 0
  }
  if (starts('<?xml') && !past('>')) return false
  while (starts('<!--')) {
    at += 4
    if (!past('-->')) return false
  }
  if (starts('<!doctype svg') && !past('>')) return false
  return starts('<svg') && /[\s>]/.test(head[at + 4] ?? '')
}
// The size an image is laid out at, from its header: PNG, GIF, WebP, JPEG (turned as its Exif
// orientation says) and SVG with absolute width and height. Null when the header doesn't say.
export function imageSize(bytes: Buffer, type: ImageType): { width: number; height: number } | null {
  const size = (width: number, height: number) =>
    width > 0 && height > 0 && width <= 100000 && height <= 100000 ? { width, height } : null
  try {
    if (type === 'image/png') return size(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
    if (type === 'image/gif') return size(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
    if (type === 'image/webp') {
      const chunk = bytes.subarray(12, 16).toString('ascii')
      if (chunk === 'VP8 ')
        return size(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
      if (chunk === 'VP8L') {
        const bits = bytes.readUInt32LE(21)
        return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
      }
      if (chunk === 'VP8X') return size(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1)
      return null
    }
    if (type === 'image/svg+xml') {
      // The root's tag: from the first "<svg" to the ">" after it, found without rescanning.
      const text = bytes.subarray(0, 8192).toString('utf8')
      const open = /<svg\b/i.exec(text)?.index ?? -1
      const close = open < 0 ? -1 : text.indexOf('>', open)
      const root = close < 0 ? '' : text.slice(open, close + 1)
      const length = (name: string) => {
        const value = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)\\s*(?:px\\s*)?["']`, 'i').exec(root)
        return value ? Math.round(Number(value[1])) : 0
      }
      return size(length('width'), length('height'))
    }
    // JPEG: the first frame header gives the size; an Exif orientation of 5 to 8 turns it.
    let orientation = 1,
      at = 2
    while (at + 4 <= bytes.length) {
      if (bytes[at] !== 0xff) return null
      const marker = bytes[at + 1]!
      if (marker === 0xff) {
        at++
        continue
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2
        continue
      }
      if (marker === 0xd9 || marker === 0xda) return null
      const length = bytes.readUInt16BE(at + 2)
      if (marker === 0xe1 && bytes.subarray(at + 4, at + 10).toString('latin1') === 'Exif\0\0') {
        const tiff = at + 10
        const little = bytes.subarray(tiff, tiff + 2).toString('ascii') === 'II'
        const u16 = (offset: number) => (little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset))
        const u32 = (offset: number) => (little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset))
        const ifd = tiff + u32(tiff + 4)
        const entries = u16(ifd)
        for (let entry = 0; entry < entries && entry < 512; entry++) {
          const field = ifd + 2 + entry * 12
          if (u16(field) === 0x0112) orientation = u16(field + 8)
        }
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        const height = bytes.readUInt16BE(at + 5),
          width = bytes.readUInt16BE(at + 7)
        return orientation >= 5 && orientation <= 8 ? size(height, width) : size(width, height)
      }
      at += 2 + length
    }
    return null
  } catch {
    return null
  }
}
// Whether a PNG can have transparent pixels: an alpha channel, or a transparency chunk before its
// image data.
export function pngMayBeTransparent(bytes: Buffer) {
  const colorType = bytes[25]
  if (colorType === 4 || colorType === 6) return true
  const data = bytes.indexOf('IDAT', 8, 'latin1')
  const chunk = bytes.indexOf('tRNS', 8, 'latin1')
  return chunk >= 0 && (data < 0 || chunk < data)
}
// Whether a bitmap (4 bytes a pixel, premultiplied, in `order`) is dark marks on a transparent
// ground: at least 15% of it clear, and at least 60% of its opaque pixels dark. A logo drawn for a
// white page, which vanishes on a dark one.
export function darkOnClearPixels(data: Uint8Array, width: number, height: number, order: 'bgra' | 'rgba' = 'bgra') {
  const total = width * height
  if (!total || data.length < total * 4) return false
  let clear = 0,
    opaque = 0,
    dark = 0
  const red = order === 'bgra' ? 2 : 0,
    blue = order === 'bgra' ? 0 : 2
  for (let at = 0; at < total * 4; at += 4) {
    const alpha = data[at + 3]!
    if (alpha < 40) clear++
    else if (alpha >= 200) {
      opaque++
      const unpremultiply = 255 / alpha
      const brightness =
        (299 * Math.min(255, data[at + red]! * unpremultiply) +
          587 * Math.min(255, data[at + 1]! * unpremultiply) +
          114 * Math.min(255, data[at + blue]! * unpremultiply)) /
        1000
      if (brightness < 100) dark++
    }
  }
  return clear / total >= 0.15 && opaque >= total * 0.02 && dark / opaque >= 0.6
}
// The same for image bytes, decoded by Electron at no more than 64px wide. PNG (when it can be
// transparent), and GIF or WebP where the system decodes them; JPEG has no transparency and SVG is
// not decoded. Large images (more than 2 MB, or 4 megapixels by their header) are no logos and
// are skipped.
export async function darkOnClear(bytes: Buffer, type: ImageType): Promise<boolean> {
  if (type === 'image/jpeg' || type === 'image/svg+xml' || bytes.length > 2_000_000) return false
  if (type === 'image/png' && !pngMayBeTransparent(bytes)) return false
  const size = imageSize(bytes, type)
  if (size && size.width * size.height > 4_000_000) return false
  try {
    const { nativeImage } = await import('electron')
    let image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) return false
    if (image.getSize().width > 64) image = image.resize({ width: 64, quality: 'good' })
    const { width, height } = image.getSize()
    return darkOnClearPixels(image.toBitmap(), width, height)
  } catch {
    return false
  }
}

// The most pixels an image a window decodes may have: its bytes don't bound it (a few kilobytes
// of PNG can claim 8192×8192). A raster image whose header gives no size isn't decoded either; an
// SVG is drawn at the size it lays out at.
export const PREVIEW_PIXELS = 50_000_000
export function withinPixels(size: { width: number; height: number } | null, type: ImageType, limit: number) {
  if (type === 'image/svg+xml') return !size || size.width * size.height <= limit
  return !!size && size.width * size.height <= limit
}
export function previewBytes(bytes: Buffer, mimeType: string): AttachmentPreview {
  const type = imageType(bytes, mimeType)
  if (type && bytes.length <= 10000000) {
    const size = imageSize(bytes, type)
    if (withinPixels(size, type, PREVIEW_PIXELS))
      return { kind: 'image', content: bytes.toString('base64'), mimeType: type, ...(size ?? {}) }
  }
  if (mimeType.toLowerCase() === 'text/plain' && bytes.length <= 1000000)
    return { kind: 'text', content: decodeText(bytes) }
  return { kind: 'unavailable', content: 'Preview unavailable. Download to view this file.' }
}

// The private temporary folders Volplane writes mail into: an invite for the calendar app, a PDF
// to preview, a page to print. Those this process still uses are kept apart from the sweep.
const TEMPORARY = { invite: 'volplane-invite-', preview: 'volplane-preview-', print: 'volplane-print-' } as const,
  TEMPORARY_KEPT = 10 * 60000
const inUse = new Set<string>()
export async function temporaryFolder(kind: keyof typeof TEMPORARY) {
  const directory = await mkdtemp(join(tmpdir(), TEMPORARY[kind]))
  inUse.add(directory)
  return directory
}
export async function removeTemporary(directory: string) {
  try {
    await rm(directory, { recursive: true, force: true })
  } finally {
    inUse.delete(directory)
  }
}

// Hands a calendar invite to the system's calendar app (Calendar on macOS, the .ics handler on
// Windows): written to a private temporary folder, marked as downloaded, opened, and removed a
// while later, once the app has read it.
export async function openCalendarFile(ics: string, open: (path: string) => Promise<string>) {
  const directory = await temporaryFolder('invite')
  try {
    await chmod(directory, 0o700)
    const path = join(directory, 'invite.ics')
    await saveMarked(path, Buffer.from(ics, 'utf8'))
    const failed = await open(path)
    if (failed) throw new AppError('invalid', 'The invite could not be opened. Try again.')
    setTimeout(() => void removeTemporary(directory), TEMPORARY_KEPT).unref()
  } catch (error) {
    await removeTemporary(directory)
    throw error
  }
}

// A Quit, a crash or a kill before such a folder was removed (an invite not yet read, a print
// dialog still open, a preview under way) leaves the mail in it in the temporary folder. The next
// start removes those old enough that nothing still reads them, never one this process uses.
export async function sweepTemporary(now = Date.now(), root = tmpdir()) {
  const prefixes = Object.values(TEMPORARY)
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!prefixes.some((prefix) => name.startsWith(prefix))) continue
    const path = join(root, name)
    if (inUse.has(path)) continue
    const info = await lstat(path).catch(() => null)
    if (info?.isDirectory() && ownedByUser(info) && now - info.mtimeMs > TEMPORARY_KEPT)
      await rm(path, { recursive: true, force: true }).catch(() => {})
  }
}

// At the start, and again once a folder a crash left just before it can no longer be in use: a
// relaunch minutes after a crash finds that folder too young, and Volplane may then run for weeks.
export function sweepTemporaryAtStart(root = tmpdir()) {
  setTimeout(() => void sweepTemporary(Date.now(), root), TEMPORARY_KEPT + 60000).unref()
  return sweepTemporary(Date.now(), root)
}

// macOS renders the first page outside the renderer. Only a PNG crosses the bridge, never
// active PDF content or a filesystem path. The private, quarantined input is removed afterwards.
export async function previewPdf(bytes: Buffer): Promise<AttachmentPreview> {
  const unavailable: AttachmentPreview = {
    kind: 'unavailable',
    content: 'Preview unavailable. Download to view this file.'
  }
  if (bytes.length > 10000000 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-')
    return unavailable
  const directory = await temporaryFolder('preview')
  try {
    await chmod(directory, 0o700)
    const path = join(directory, 'attachment.pdf')
    await saveMarked(path, bytes)
    const { nativeImage } = await import('electron')
    const image = await nativeImage.createThumbnailFromPath(path, { width: 1200, height: 1600 })
    if (image.isEmpty()) return unavailable
    const png = image.toPNG()
    if (!png.length || png.length > 10000000) return unavailable
    return { kind: 'pdf', content: png.toString('base64') }
  } catch {
    return unavailable
  } finally {
    await removeTemporary(directory)
  }
}
