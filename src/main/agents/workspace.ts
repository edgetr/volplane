import { chmod, lstat, mkdir, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { saveMarked, safeDownloadName } from '../mail/attachments'
import { posix } from '../posix'

// Volplane's own folders for coding tasks, one per task under `<userData>/agent-tasks/`: the
// folder a task with no project runs in, or where the mail's attachments go for a task in a
// project (never into the project itself). Owner-only where POSIX has modes. Only folders named
// by a task ID directly under the root are ever made, measured or removed, and nothing here
// follows a link: a link inside a folder is removed as a link, and a root or folder that is a
// link is refused.

export const WORKSPACE = {
  // A finished task's folder stays this long for a follow-up.
  keep: 24 * 60 * 60_000,
  // All of them together; past it the oldest finished go first.
  cap: 1_000_000_000,
  // Entries measured in one folder before the rest is taken to be as large as the cap.
  entries: 200_000
} as const
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const ATTACHMENTS = 'attachments'
// The files Claude Code, Codex and Gemini read as instructions from the folders they work in.
const AGENT_FILES = /^(?:claude(?:\.local)?|agents(?:\.override)?|gemini)\.md$/i

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class Workspaces {
  constructor(readonly root: string) {}

  folder(id: string) {
    if (!ID.test(id)) throw new Error('Not a task folder.')
    return join(this.root, id)
  }
  // Whether the task's folder is there, as a real folder.
  async exists(id: string) {
    const info = await lstat(this.folder(id)).catch(() => null)
    return !!info?.isDirectory()
  }
  // The root and the task's folder (with its attachments/ when asked), owner-only, made when
  // missing.
  async make(id: string, attachments = false) {
    await this.real(this.root)
    const folder = this.folder(id)
    await this.real(folder)
    if (attachments) await this.real(join(folder, ATTACHMENTS))
    return folder
  }
  private async real(path: string) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const info = await lstat(path)
    if (!info.isDirectory()) throw new Error('The task folder is not a folder.')
    if (posix && (info.mode & 0o777) !== 0o700) await chmod(path, 0o700)
  }
  // Writes one attachment into the folder's attachments/ under a name no other file there has,
  // owner-only and marked as downloaded (the quarantine flag, or the Mark of the Web), from bytes
  // the caller holds once. Returns its path.
  async addFile(id: string, name: string, bytes: Uint8Array) {
    const folder = join(await this.make(id, true), ATTACHMENTS)
    // Never under a name a coding agent loads as its own instructions when it works in the folder.
    const named = safeDownloadName(name)
    const safe = AGENT_FILES.test(named) ? `attachment-${named}` : named
    const dot = safe.lastIndexOf('.')
    const [stem, extension] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, '']
    for (let copy = 1; copy < 100; copy++) {
      const target = join(folder, copy === 1 ? safe : `${stem} ${copy}${extension}`)
      // Case-insensitive file systems (macOS, Windows) take two spellings as one file.
      const taken = await lstat(target).then(() => true, (error: unknown) => !missing(error))
      if (taken) continue
      await saveMarked(target, bytes)
      return target
    }
    throw new Error('Too many files with that name.')
  }
  // The task folders there are, each with its size on disk (links counted as themselves).
  async list(): Promise<{ id: string; bytes: number }[]> {
    const root = await lstat(this.root).catch(() => null)
    if (!root?.isDirectory()) return []
    const found: { id: string; bytes: number }[] = []
    for (const entry of await readdir(this.root, { withFileTypes: true }))
      if (ID.test(entry.name) && entry.isDirectory()) found.push({ id: entry.name, bytes: await measure(join(this.root, entry.name)) })
    return found
  }
  async remove(id: string) {
    const root = await lstat(this.root).catch(() => null)
    if (!root?.isDirectory()) return
    await removeTree(this.folder(id))
  }
}

// What a folder holds, without following links; past `WORKSPACE.entries` it counts as the cap.
async function measure(path: string) {
  let bytes = 0,
    entries = 0
  const stack = [path]
  while (stack.length) {
    const folder = stack.pop()!
    const list = await readdir(folder, { withFileTypes: true }).catch(() => [])
    for (const entry of list) {
      if (++entries > WORKSPACE.entries) return Math.max(bytes, WORKSPACE.cap)
      const item = join(folder, entry.name)
      if (entry.isDirectory()) stack.push(item)
      else bytes += (await lstat(item).catch(() => null))?.size ?? 0
    }
  }
  return bytes
}

// Removes a folder and everything in it, never following a link: a symbolic link or a Windows
// junction is removed itself (rmdir for one that points at a folder), its target left alone. A
// read-only file or folder (one a tool made so) is made writable first.
export async function removeTree(path: string): Promise<void> {
  const info = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return null
    throw error
  })
  if (!info) return
  if (info.isDirectory() && !info.isSymbolicLink()) {
    for (const name of await readdir(path).catch(async () => {
      await chmod(path, 0o700)
      return readdir(path)
    }))
      await removeTree(join(path, name)).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
        await chmod(path, 0o700)
        await removeTree(join(path, name))
      })
    await rmdir(path).catch((error: unknown) => {
      if (!missing(error)) throw error
    })
    return
  }
  await unlink(path).catch(async (error: NodeJS.ErrnoException) => {
    if (missing(error)) return
    if (info.isSymbolicLink()) {
      // A Windows directory link or junction goes with rmdir, which removes the link only.
      if (error.code === 'EPERM' || error.code === 'EISDIR') return rmdir(path)
      throw error
    }
    // Windows refuses to delete a read-only file; on POSIX the folder's mode decides, which the
    // caller makes writable.
    if (posix || (error.code !== 'EPERM' && error.code !== 'EACCES')) throw error
    await chmod(path, 0o600)
    await unlink(path)
  })
}
