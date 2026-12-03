import { execFile, spawn } from 'node:child_process'

// Every program Volplane starts on macOS, except its keychain helper, runs in a session of its own.
// The helper answers only a child in Volplane's own session and process group
// (native/keychain/main.swift), so a program Volplane runs that execs the helper in its own place
// (a line in the user's shell startup files, a coding agent, a CLI found first on PATH) is refused
// instead of handing the password to whatever Volplane does with that program's output. On Windows
// there is no helper, and a detached child would get a console of its own, so nothing changes there.
export const ownSession = (): { detached?: true } => (process.platform === 'win32' ? {} : { detached: true })

type Options = { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; windowsHide?: boolean }
type Done = (error: (Error & { code?: number | string | null }) | null, stdout: string, stderr: string) => void

// execFile, in a session of its own: execFile hands spawn a fixed list of options and drops
// `detached`. Output past maxBuffer, or a run past its timeout, ends everything it started (its
// process group) and fails, as execFile's would.
export function runFile(command: string, args: string[], options: Options, done: Done) {
  if (process.platform === 'win32')
    return void execFile(command, args, options, (error, stdout, stderr) => done(error, String(stdout), String(stderr)))
  const limit = options.maxBuffer ?? 1024 * 1024
  const out: Buffer[] = []
  const err: Buffer[] = []
  let size = 0
  let finished = false
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    return void done(error as Error, '', '')
  }
  const end = () => {
    try {
      if (child.pid && child.exitCode === null) process.kill(-child.pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  const finish = (error: (Error & { code?: number | string | null }) | null) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    done(error, Buffer.concat(out).toString('utf8'), Buffer.concat(err).toString('utf8'))
  }
  const timer = options.timeout
    ? setTimeout(() => {
        end()
        finish(Object.assign(new Error(`${command} timed out`), { code: 'ETIMEDOUT' }))
      }, options.timeout)
    : undefined
  const collect = (into: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length
    if (size > limit) {
      end()
      return finish(Object.assign(new Error(`${command} wrote too much`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
    }
    into.push(chunk)
  }
  child.stdout?.on('data', collect(out))
  child.stderr?.on('data', collect(err))
  child.on('error', (error) => finish(error))
  child.on('close', (code, signal) =>
    finish(code === 0 ? null : Object.assign(new Error(`${command} failed (${code ?? signal})`), { code }))
  )
}
