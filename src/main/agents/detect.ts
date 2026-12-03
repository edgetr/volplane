import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { AgentInstall, CodingAgent } from './types'
import { runFile } from '../own-session'
import { redact } from './redact'

const SENTINEL = '__VOLPLANE_ENV__'
const SHELL_TIMEOUT = 5000
const VERSION_TIMEOUT = 10000

let cached: Promise<NodeJS.ProcessEnv> | null = null

// The user's login-shell environment. An app opened from Finder inherits launchd's bare PATH, so
// CLIs installed through Homebrew, npm or a version manager would be invisible without it.
// Resolved once; any failure falls back to this process's environment. A Windows app inherits the
// user's own PATH, so there it is this process's.
export function shellEnv(): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32') return Promise.resolve({ ...process.env })
  cached ??= readShellEnv().catch(() => ({ ...process.env }))
  return cached
}

function readShellEnv(): Promise<NodeJS.ProcessEnv> {
  const shell = process.env.SHELL && process.env.SHELL.startsWith('/') ? process.env.SHELL : '/bin/zsh'
  return new Promise((resolve) => {
    // In a session of its own (own-session.ts), which also lets a timeout end everything it started.
    const child = spawn(shell, ['-ilc', `printf '%s' ${SENTINEL}; /usr/bin/env -0; printf '%s' ${SENTINEL}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true
    })
    const chunks: Buffer[] = []
    let size = 0
    const done = (env: NodeJS.ProcessEnv): void => {
      clearTimeout(timer)
      try {
        if (child.exitCode === null && child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // already gone
      }
      resolve(env)
    }
    const timer = setTimeout(() => done({ ...process.env }), SHELL_TIMEOUT)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 1 << 20) chunks.push(chunk)
    })
    child.on('error', () => done({ ...process.env }))
    child.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const start = text.indexOf(SENTINEL)
      const end = text.lastIndexOf(SENTINEL)
      if (start < 0 || end <= start) return done({ ...process.env })
      const env: NodeJS.ProcessEnv = {}
      for (const entry of text.slice(start + SENTINEL.length, end).split('\0')) {
        const at = entry.indexOf('=')
        if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1)
      }
      done(env.PATH ? { ...process.env, ...env } : { ...process.env })
    })
  })
}

const windows = process.platform === 'win32'

// Directories searched for the CLIs: the shell's PATH first, then the usual install locations
// (on Windows, Claude Code's native installer puts claude.exe in ~\.local\bin and npm puts its
// shims in %APPDATA%\npm).
export function searchPath(env: NodeJS.ProcessEnv, home = homedir()): string[] {
  const dirs = windows
    ? [
        ...(env.PATH ?? env.Path ?? '').split(delimiter),
        join(home, '.local', 'bin'),
        join(home, '.claude', 'local'),
        ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : [])
      ]
    : [...(env.PATH ?? '').split(delimiter), join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin']
  return [...new Set(dirs.filter((dir) => (windows ? isAbsolute(dir) : dir.startsWith('/'))))]
}

export function findBinary(name: string, dirs: string[]): string | null {
  // Windows runs a program by its extension: a native .exe first, then an npm .cmd shim.
  const names = windows ? [`${name}.exe`, `${name}.cmd`] : [name]
  for (const dir of dirs)
    for (const file of names) {
      const candidate = join(dir, file)
      try {
        if (!statSync(candidate).isFile()) continue
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // not here
      }
    }
  return null
}

// How to start a CLI. An npm shim (codex.cmd) only runs through cmd.exe, which would parse the
// arguments again, so it is read for the script it wraps and that script runs under node itself:
// the node beside the shim, as the shim would choose, else the one on PATH.
export function launcher(binary: string, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  if (!windows || !/\.cmd$/i.test(binary)) return { command: binary, args: [] }
  let shim: string
  try {
    shim = readFileSync(binary, 'utf8')
  } catch {
    return null
  }
  const script = shim.match(/"%(?:~dp0|dp0)%\\?([^"%]+\.(?:c?js|mjs))"/i)?.[1]
  if (!script) return null
  const target = join(dirname(binary), script)
  const node = findBinary('node', [dirname(binary), ...searchPath(env)])
  if (!node || !/\.exe$/i.test(node)) return null
  return { command: node, args: [target] }
}

// The environment a CLI runs in: the shell's, with the CLI's own directory first on PATH (an npm
// install is a node script that needs the node beside it) and without variables that would make
// it think it runs nested inside another agent or inside Electron.
export function agentEnv(binary: string, base: NodeJS.ProcessEnv, home = homedir()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (/^(ELECTRON_|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|CODEX_SANDBOX|VITE_|VOLPLANE_)/.test(key)) continue
    env[key] = value
  }
  env.PATH = [dirname(binary), ...searchPath(base, home)].filter((d, i, all) => all.indexOf(d) === i).join(delimiter)
  return env
}

function version(binary: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const start = launcher(binary, env)
  if (!start) return Promise.resolve(null)
  return new Promise((resolve) => {
    runFile(start.command, [...start.args, '--version'], { env, timeout: VERSION_TIMEOUT, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null)
      const line = stdout.trim().split('\n')[0] ?? ''
      resolve(line.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? (redact(line).slice(0, 80) || null))
    })
  })
}

export async function detectAgent(
  agent: CodingAgent,
  options: { env?: NodeJS.ProcessEnv; home?: string } = {}
): Promise<AgentInstall | null> {
  const home = options.home ?? homedir()
  const env = options.env ?? (await shellEnv())
  const path = findBinary(agent, searchPath(env, home))
  if (!path) return null
  const found = await version(path, agentEnv(path, env, home))
  return found ? { agent, path, version: found } : null
}

export async function detectAgents(
  options: { env?: NodeJS.ProcessEnv; home?: string } = {}
): Promise<Record<CodingAgent, AgentInstall | null>> {
  const [claude, codex] = await Promise.all([detectAgent('claude', options), detectAgent('codex', options)])
  return { claude, codex }
}
