import { constants } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, normalize, parse, sep } from 'node:path'
import type { AgentProject, CodingAgent } from './types'
import { runFile } from '../own-session'

// Projects the user's agents already know, read from their own records and never written to,
// except for `importToCodex`. Claude needs no import: a headless run in a folder records it in
// ~/.claude.json and ~/.claude/projects itself (print mode skips the trust dialog).

const LIMITS = {
  claudeJson: 16 << 20,
  claudeDirs: 60,
  claudeFilesPerDir: 2,
  dirEntries: 2000,
  head: 48 << 10,
  codexConfig: 4 << 20,
  codexSessions: 40,
  projects: 200
}

type Found = { path: string; agent: CodingAgent; lastUsed?: number }

async function readBounded(path: string, max: number): Promise<string | null> {
  try {
    const handle = await open(path, constants.O_RDONLY)
    try {
      const buffer = Buffer.alloc(max)
      const { bytesRead } = await handle.read(buffer, 0, max, 0)
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

async function entries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).slice(0, LIMITS.dirEntries)
  } catch {
    return []
  }
}

async function mtime(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

// The first `"cwd":"…"` in a JSONL head, also when the head cuts a line short.
function cwdIn(head: string): string | null {
  const match = head.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/)
  if (!match?.[1]) return null
  try {
    const value: unknown = JSON.parse(match[1])
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

async function claudeProjects(home: string): Promise<Found[]> {
  const found: Found[] = []
  const config = await readBounded(join(home, '.claude.json'), LIMITS.claudeJson)
  if (config) {
    try {
      const projects = (JSON.parse(config) as { projects?: unknown }).projects
      if (projects && typeof projects === 'object') for (const path of Object.keys(projects)) found.push({ path, agent: 'claude' })
    } catch {
      // unreadable or cut short: sessions below still count
    }
  }
  const root = join(home, '.claude', 'projects')
  const dirs = await Promise.all((await entries(root)).map(async (name) => ({ dir: join(root, name), at: await mtime(join(root, name)) })))
  const newest = dirs.filter((d): d is { dir: string; at: number } => d.at !== null).sort((a, b) => b.at - a.at).slice(0, LIMITS.claudeDirs)
  await Promise.all(
    newest.map(async ({ dir }) => {
      const files = await Promise.all(
        (await entries(dir)).filter((n) => n.endsWith('.jsonl')).map(async (n) => ({ file: join(dir, n), at: await mtime(join(dir, n)) }))
      )
      const sessions = files.filter((f): f is { file: string; at: number } => f.at !== null).sort((a, b) => b.at - a.at)
      const lastUsed = sessions[0]?.at
      // A session can open with a pasted image before its first cwd, so try the next one too.
      for (const { file } of sessions.slice(0, LIMITS.claudeFilesPerDir)) {
        const cwd = cwdIn((await readBounded(file, LIMITS.head)) ?? '')
        if (cwd) {
          found.push({ path: cwd, agent: 'claude', lastUsed })
          break
        }
      }
    })
  )
  return found
}

// TOML basic-string escapes, enough for paths.
function unescapeToml(value: string): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, esc: string) => {
    if (esc[0] === 'u' || esc[0] === 'U') return String.fromCodePoint(parseInt(esc.slice(1), 16))
    return ({ b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' } as Record<string, string>)[esc] ?? esc
  })
}

export function escapeToml(value: string): string {
  return value.replace(/[\\"\u0000-\u001f\u007f]/g, (c) =>
    c === '\\' ? '\\\\' : c === '"' ? '\\"' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

const KEY = String.raw`(?:"((?:[^"\\]|\\.)*)"|'([^']*)')`
const keyOf = (m: RegExpMatchArray): string => (m[1] !== undefined ? unescapeToml(m[1]) : (m[2] ?? ''))

// Paths under `projects` in Codex's config.toml, in any of the forms TOML allows for a simple
// table: `[projects."<path>"]`, `"<path>" = …` inside `[projects]`, or `projects."<path>".x = …`
// at the top level. Not a TOML parser; multi-line strings that look like headers are not handled.
export function codexConfigProjects(toml: string): string[] {
  const paths: string[] = []
  let table: string | null = ''
  for (const line of toml.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\[?\s*(.*?)\s*\]\]?\s*(?:#.*)?$/)
    if (header) {
      const inner = header[1] ?? ''
      const project = inner.match(new RegExp(`^projects\\s*\\.\\s*${KEY}`))
      if (project) paths.push(keyOf(project))
      table = project ? null : inner
      continue
    }
    if (table === 'projects') {
      const key = line.match(new RegExp(`^\\s*${KEY}\\s*[.=]`))
      if (key) paths.push(keyOf(key))
    } else if (table === '') {
      const dotted = line.match(new RegExp(`^\\s*projects\\s*\\.\\s*${KEY}\\s*[.=]`))
      if (dotted) paths.push(keyOf(dotted))
    }
  }
  return paths
}

// The newest rollout files, walking sessions/YYYY/MM/DD newest first.
async function newestRollouts(root: string, limit: number): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    const names = (await entries(dir)).sort().reverse()
    if (depth === 3) {
      for (const name of names) if (out.length < limit && /^rollout-.*\.jsonl$/.test(name)) out.push(join(dir, name))
      return
    }
    for (const name of names) {
      if (out.length >= limit) return
      if (/^\d+$/.test(name)) await walk(join(dir, name), depth + 1)
    }
  }
  await walk(root, 0)
  return out
}

async function codexProjects(home: string): Promise<Found[]> {
  const found: Found[] = []
  const config = await readBounded(join(home, '.codex', 'config.toml'), LIMITS.codexConfig)
  if (config) for (const path of codexConfigProjects(config)) found.push({ path, agent: 'codex' })
  const files = await newestRollouts(join(home, '.codex', 'sessions'), LIMITS.codexSessions)
  await Promise.all(
    files.map(async (file) => {
      const cwd = cwdIn((await readBounded(file, 16 << 10)) ?? '')
      if (cwd) found.push({ path: cwd, agent: 'codex', lastUsed: (await mtime(file)) ?? undefined })
    })
  )
  return found
}

// Separators as this platform's paths write them: Windows takes either slash.
const SEPARATOR = sep === '\\' ? '[\\\\/]' : '/'
const WORKTREE = new RegExp(`${SEPARATOR}\\.(claude|codex)${SEPARATOR}worktrees(${SEPARATOR}|$)`)
const TRAILING = new RegExp(`(.)${SEPARATOR}+$`)

// A folder's path as Volplane keeps it: normalised, without trailing separators but for a root.
export function folderPath(path: string) {
  const value = normalize(path)
  return value === parse(value).root ? value : value.replace(TRAILING, '$1')
}
// A UNC, device or NT path (\\server\share, //server/share, \\?\, \\.\, \??\): Windows reaches
// the network or a device for it, so no folder is taken from one and none is opened or stat'ed.
// No folder dialog on macOS gives such a path, so the check needs no platform of its own.
export const networkPath = (path: string) => /^(?:\\|[\\/]{2})/.test(path)

// Agent worktrees, scratch folders, the agents' own folders, home itself and temporary
// directories outside home are not projects.
export function excluded(path: string, home: string): boolean {
  const inside = (root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  if (path === home || path === parse(path).root) return true
  if (WORKTREE.test(path)) return true
  if ([join(home, '.t3', 'worktrees'), join(home, '.t3', 'scratch'), join(home, '.claude'), join(home, '.codex')].some(inside))
    return true
  const temporary = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', normalize(tmpdir())]
  return !inside(home) && temporary.some(inside)
}

export async function listProjects(home = homedir()): Promise<AgentProject[]> {
  const found = (await Promise.all([claudeProjects(home), codexProjects(home)])).flat()
  const merged = new Map<string, AgentProject>()
  for (const { path: raw, agent, lastUsed } of found) {
    if (!isAbsolute(raw) || networkPath(raw)) continue
    const path = folderPath(raw)
    if (excluded(path, home)) continue
    const project = merged.get(path) ?? { path, name: basename(path), agents: [] }
    if (!project.agents.includes(agent)) project.agents.push(agent)
    if (lastUsed !== undefined && (project.lastUsed === undefined || lastUsed > project.lastUsed)) project.lastUsed = lastUsed
    merged.set(path, project)
  }
  const existing = await Promise.all(
    [...merged.values()].map(async (p) => {
      try {
        return (await stat(p.path)).isDirectory() ? p : null
      } catch {
        return null
      }
    })
  )
  return existing
    .filter((p): p is AgentProject => p !== null)
    .map((p) => ({ ...p, agents: p.agents.sort() }))
    .sort((a, b) => (b.lastUsed ?? -1) - (a.lastUsed ?? -1) || a.name.localeCompare(b.name))
    .slice(0, LIMITS.projects)
}

// The config with the folder's own `[projects."<path>"]` table marked trusted: its trust_level
// line set, or added under the header. Null when it is trusted already. Every other line stays as
// it is. A folder listed only in another form (a key under `[projects]`, a dotted key) is not
// edited; it throws unless that entry already says trusted.
export function trustInCodex(toml: string, path: string): string | null {
  const target = normalize(path)
  const lines = toml.split('\n')
  let header = -1
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^\s*\[\s*(.*?)\s*\]\s*(?:#.*)?\r?$/)
    const project = match?.[1]?.match(new RegExp(`^projects\\s*\\.\\s*${KEY}$`))
    if (project && normalize(keyOf(project)) === target) header = index
  }
  if (header < 0) {
    if (!codexConfigProjects(toml).some((value) => normalize(value) === target)) return null
    const entry = lines.find((line) => line.includes(target) || line.includes(escapeToml(target)))
    if (entry && /trust_level\s*=\s*["']trusted["']/.test(entry)) return null
    throw new Error('Codex lists this folder in a form Volplane does not edit. Trust it in Codex')
  }
  let end = lines.length
  for (let index = header + 1; index < lines.length; index++)
    if (/^\s*\[/.test(lines[index]!)) {
      end = index
      break
    }
  for (let index = header + 1; index < end; index++) {
    if (!lines[index]!.includes('trust_level')) continue
    // The key bare or quoted, with a string value; any other way of writing it is left alone.
    const trust = lines[index]!.match(/^(\s*)(?:trust_level|"trust_level"|'trust_level')\s*=\s*(["'])(.*?)\2\s*(?:#.*)?\r?$/)
    if (!trust) throw new Error('Codex sets trust for this folder in a form Volplane does not edit. Trust it in Codex')
    if (trust[3] === 'trusted') return null
    lines[index] = `${trust[1]}trust_level = "trusted"`
    return lines.join('\n')
  }
  lines.splice(header + 1, 0, 'trust_level = "trusted"')
  return lines.join('\n')
}

// Marks a folder trusted for Codex, as its own trust prompt would: a new table appended, or the
// folder's existing table marked trusted. Returns false when Codex already trusts it.
export async function importToCodex(path: string, home = homedir()): Promise<boolean> {
  if (!isAbsolute(path) || !(await stat(path)).isDirectory()) throw new Error('Not a folder')
  const dir = join(home, '.codex')
  const file = join(dir, 'config.toml')
  let current = ''
  try {
    current = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  const target = normalize(path)
  if (codexConfigProjects(current).some((p) => normalize(p) === target)) {
    const next = trustInCodex(current, target)
    if (next === null) return false
    // Written beside it and renamed over it, so Codex never reads half a file.
    const temporary = `${file}.volplane-${process.pid}`
    await writeFile(temporary, next, { mode: 0o600 })
    await rename(temporary, file)
    return true
  }
  const lead = current === '' ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  await appendFile(file, `${lead}[projects."${escapeToml(target)}"]\ntrust_level = "trusted"\n`, { mode: 0o600 })
  return true
}

// A new empty folder with a Git repository, for a task that starts a project.
export async function createProject(parentDir: string, name: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const clean = name.trim()
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u.test(clean) || clean.endsWith('.') || clean.endsWith(' '))
    throw new Error('Invalid project name')
  if (!isAbsolute(parentDir) || !(await stat(parentDir)).isDirectory()) throw new Error('Not a folder')
  const path = join(parentDir, clean)
  await mkdir(path)
  try {
    await new Promise<void>((resolve, reject) =>
      runFile('git', ['init', '-q'], { cwd: path, env, timeout: 15000, windowsHide: true }, (error) => (error ? reject(new Error('git init failed')) : resolve()))
    )
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
  return path
}
