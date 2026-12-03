import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import nodePath, { basename, extname, isAbsolute, join, relative, sep, type PlatformPath } from 'node:path'
import type { MailRepository } from '../../data/repository'
import { AiFiles, type AiLocalFile } from '../../shared/ai'
import { mapConcurrent } from '../concurrent'

// Files on this Mac that Volplane AI may find and attach, only inside the folders the user chose in
// Settings (Desktop, Documents and Downloads to start) and only while the user has turned it on. A
// search reads names, sizes and dates, never contents; a file goes into a draft only when the user
// approves the card that lists it, and is read again then, unchanged since the card was made.

export const FILE_LIMIT = { results: 20, matches: 500, visited: 6000, depth: 6, attach: 10, bytes: 20000000, ms: 2500 }
const SKIP = new Set(['node_modules', 'Library', 'Applications', '.Trash', 'DerivedData', '__pycache__', 'Pods'])
// Folders macOS shows as single files (apps, libraries, documents saved as packages).
const PACKAGES = new Set(['.app', '.bundle', '.framework', '.plugin', '.kext', '.photoslibrary', '.musiclibrary', '.imovielibrary', '.tvlibrary', '.fcpbundle', '.logicx', '.band', '.pages', '.numbers', '.key', '.rtfd', '.xcodeproj', '.xcworkspace', '.playground', '.sparsebundle', '.dmg', '.pkg', '.mpkg', '.scriptd', '.workflow', '.prefpane', '.saver', '.appex', '.xpc', '.qlgenerator', '.mdimporter', '.mailbundle'])
export const isPackage = (name: string) => PACKAGES.has(extname(name).toLowerCase())
const KEY = 'ai-files'

export const defaultFolders = (home = homedir()) => ['Desktop', 'Documents', 'Downloads'].map((name) => join(home, name))

export function fileSettings(repo: MailRepository): AiFiles {
  const value = repo.setting(KEY, (stored) => AiFiles.parse(stored), { enabled: false, folders: defaultFolders() })
  // A folder an earlier version stored that is no longer allowed is never searched.
  return { ...value, folders: allowedFolders(value.folders) }
}
// The window may turn finding files on or off, remove folders and restore the defaults. A folder is
// added only from main's own folder dialog (addFileFolder), never by a path the window names.
export function saveFileSettings(repo: MailRepository, value: AiFiles) {
  const known = new Set([...fileSettings(repo).folders, ...allowedFolders(defaultFolders())].map(folderKey))
  return storeFiles(repo, value.enabled, allowedFolders(value.folders).filter((folder) => known.has(folderKey(folder))))
}
// A folder the user chose in main's folder dialog; null when it may not be used.
export function addFileFolder(repo: MailRepository, folder: string): AiFiles | null {
  const value = fileRoot(folder)
  if (!value) return null
  const current = fileSettings(repo)
  return storeFiles(repo, current.enabled, [...current.folders, value])
}
function storeFiles(repo: MailRepository, enabled: boolean, folders: string[]) {
  const next = AiFiles.parse({ enabled, folders: allowedFolders(folders) })
  repo.saveSetting(KEY, next)
  return next
}

// A folder Volplane AI may search, as one resolved path (no trailing separator); null for the home
// folder, a folder above it, a disk's root, and a hidden folder or one inside one (~/.ssh, ~/.aws),
// which hold keys and settings rather than files to attach. Windows compares paths without case.
// `path` is this platform's node:path, or another platform's in tests.
export function fileRoot(folder: string, home = homedir(), path: PlatformPath = nodePath): string | null {
  if (!path.isAbsolute(folder)) return null
  const value = path.resolve(folder)
  const root = path.parse(value).root
  const key = (text: string) => (path.sep === '\\' ? text.toLowerCase() : text)
  const up = path.relative(key(value), key(path.resolve(home)))
  const holdsHome = !up || (up !== '..' && !up.startsWith(`..${path.sep}`) && !path.isAbsolute(up))
  if (value === root || holdsHome) return null
  if (value.slice(root.length).split(path.sep).some((part) => part.startsWith('.'))) return null
  return value
}
const folderKey = (folder: string) => (sep === '\\' ? folder.toLowerCase() : folder)
// The folders that may be used, each once.
function allowedFolders(folders: string[]) {
  const seen = new Set<string>()
  const allowed: string[] = []
  for (const folder of folders) {
    const value = fileRoot(folder)
    if (value === null || seen.has(folderKey(value))) continue
    seen.add(folderKey(value))
    allowed.push(value)
  }
  return allowed
}

const fold = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
const KINDS: Record<string, string[]> = {
  image: ['.png', '.jpg', '.jpeg', '.heic', '.gif', '.webp', '.tiff', '.bmp', '.svg'],
  pdf: ['.pdf'],
  document: ['.pdf', '.doc', '.docx', '.pages', '.txt', '.rtf', '.md', '.odt', '.key', '.ppt', '.pptx', '.numbers', '.xls', '.xlsx', '.csv'],
  archive: ['.zip', '.tar', '.gz', '.7z', '.rar'],
  any: []
}
export type FileKind = keyof typeof KINDS

// The real roots the user allowed, existing directories only.
async function roots(folders: string[]) {
  const found = await mapConcurrent(folders, 4, async (folder) => {
    try {
      const real = await realpath(folder)
      if ((await stat(real)).isDirectory()) return { folder, real }
    } catch {
      // A folder that is gone or not readable is skipped.
    }
    return null
  })
  return found.filter((value) => value !== null)
}
const inside = (path: string, root: string) => {
  const rest = relative(root, path)
  return !!rest && !rest.startsWith('..') && !isAbsolute(rest)
}

// Files whose names hold every word of the query (any order, accents ignored), newest first among
// equal matches, from a bounded walk that never follows symbolic links or enters hidden folders.
export async function findFiles(
  settings: AiFiles,
  query: string,
  kind: FileKind = 'any',
  signal?: AbortSignal
): Promise<{ files: AiLocalFile[]; complete: boolean }> {
  const words = fold(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0)
  const extensions = KINDS[kind] ?? []
  const found: (AiLocalFile & { score: number })[] = []
  let visited = 0,
    complete = true
  const started = Date.now()
  // The walk's budget, checked before every entry: a large folder stops it as soon as a folder
  // list would, and so does cancelling.
  const spent = () =>
    signal?.aborted || visited >= FILE_LIMIT.visited || found.length >= FILE_LIMIT.matches || Date.now() - started > FILE_LIMIT.ms
  walk: for (const { folder, real } of await roots(settings.folders)) {
    const queue: { path: string; depth: number }[] = [{ path: real, depth: 0 }]
    while (queue.length) {
      if (spent()) {
        complete = false
        break walk
      }
      const { path, depth } = queue.shift()!
      let entries
      try {
        entries = await readdir(path, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (spent()) {
          complete = false
          break walk
        }
        visited++
        if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue
        const full = join(path, entry.name)
        if (entry.isDirectory()) {
          // Packages (an .app, a .photoslibrary) are files to the user, not folders to search.
          if (depth + 1 < FILE_LIMIT.depth && !isPackage(entry.name)) queue.push({ path: full, depth: depth + 1 })
          continue
        }
        if (!entry.isFile()) continue
        if (extensions.length && !extensions.includes(extname(entry.name).toLowerCase())) continue
        const name = fold(entry.name)
        if (!words.every((word) => name.includes(word))) continue
        try {
          const info = await stat(full)
          found.push({
            // As the user knows it: under the folder as they chose it, not its resolved path.
            path: join(folder, relative(real, full)),
            name: entry.name,
            folder: join(basename(folder), relative(real, path)),
            size: info.size,
            modified: Math.round(info.mtimeMs),
            score: words.reduce((total, word) => total + (name.startsWith(word) ? 2 : 1), 0)
          })
        } catch {
          // Gone between listing and reading: skipped.
        }
      }
    }
  }
  found.sort((a, b) => b.score - a.score || b.modified - a.modified)
  return {
    files: found.slice(0, FILE_LIMIT.results).map(({ score: _score, ...file }) => file),
    complete
  }
}

// A file a card may attach: a regular file, no link, inside an allowed folder, within the size
// limit. The same check runs when the card is made and when it is approved.
async function inspect(settings: AiFiles, path: string) {
  if (!settings.enabled) throw new Error('Finding files is turned off in Settings → AI.')
  if (!isAbsolute(path)) throw new Error('Use a path from find_files.')
  const link = await lstat(path).catch(() => null)
  if (!link?.isFile()) throw new Error('That file is not available.')
  const real = await realpath(path)
  const root = (await roots(settings.folders)).find((value) => inside(real, value.real))
  if (!root || basename(real).startsWith('.')) throw new Error('That file is outside the folders Volplane AI may use.')
  if (link.size > FILE_LIMIT.bytes) throw new Error('That file is over the 20 MB attachment limit.')
  const file: AiLocalFile = {
    path,
    name: basename(path),
    folder: join(basename(root.folder), relative(root.real, real).split(sep).slice(0, -1).join(sep)),
    size: link.size,
    modified: Math.round(link.mtimeMs)
  }
  return { file, identity: { dev: link.dev, ino: link.ino } }
}
export async function checkFile(settings: AiFiles, path: string): Promise<AiLocalFile> {
  return (await inspect(settings, path)).file
}

// The bytes of a file the user approved, provided it is exactly the one the card showed. The file
// is opened without following a link and must be the same file (device and inode) as the one
// checked, before and after the read, so a path swapped for a link meanwhile reads nothing.
export async function readApproved(settings: AiFiles, file: AiLocalFile): Promise<Buffer> {
  const changed = () => new Error(`${file.name} changed after the card was made. Ask again for a new card.`)
  const before = await inspect(settings, file.path)
  if (before.file.size !== file.size || before.file.modified !== file.modified) throw changed()
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw changed()
  })
  try {
    const opened = await handle.stat()
    const same = (value: { dev: number; ino: number }) => value.dev === opened.dev && value.ino === opened.ino
    if (!opened.isFile() || !same(before.identity) || opened.size !== file.size || Math.round(opened.mtimeMs) !== file.modified)
      throw changed()
    const bytes = Buffer.alloc(file.size + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
      if (length > file.size) throw changed()
    }
    const after = await inspect(settings, file.path)
    if (length !== file.size || !same(after.identity) || after.file.modified !== file.modified) throw changed()
    return bytes.subarray(0, length)
  } finally {
    await handle.close()
  }
}

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}
export const mimeType = (name: string) => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'
