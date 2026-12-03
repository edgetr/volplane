import { spawn, type ChildProcess } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { agentEnv, launcher } from './detect'
import { redact } from './redact'
import { contained, stopJob } from './orphans'
import { createStream, oneLine, readClaude, readCodex, type StreamState } from './stream'
import { AGENT_LIMITS, type AgentAccess, type AgentRun, type CodingAgent } from './types'

export type AgentStart = {
  id: string
  agent: CodingAgent
  cwd: string
  prompt: string
  access: AgentAccess
  // A sessionId from an earlier run of the same agent.
  resume?: string
  // Claude only (`--append-system-prompt`); Codex has no equivalent flag.
  appendSystemPrompt?: string
  // Folders outside the project the agent reads (a task's attachments). Claude asks before
  // reading outside its working folders, so they go as `--add-dir`; Codex's sandbox reads
  // anywhere and writes only in the project.
  readDirs?: string[]
}

export type AgentRunnerOptions = {
  binary: (agent: CodingAgent) => string | null
  // Defaults to this process's; pass `shellEnv()`'s result in a packaged app.
  env?: () => NodeJS.ProcessEnv
  timeoutMs?: number
  graceMs?: number
  throttleMs?: number
  maxRuns?: number
  // A run's process group is gone (after it ended and its leftovers were stopped).
  reaped?: (pid: number) => void
}

export class AgentRunError extends Error {
  constructor(
    readonly code: 'duplicate' | 'busy' | 'limit' | 'folder' | 'missing' | 'input',
    message: string
  ) {
    super(message)
  }
}

const MAX_PROMPT = 200_000
const MAX_LINE = 8 << 20
// Never one a CLI could read as an option.
const SESSION_ID = /^\w[\w.:-]{0,199}$/

// argv after the binary. Claude: print mode streaming JSON, the prompt on stdin, auto mode's
// classifier guarding tools unless the user chose full access. Codex: `exec --json` with the
// prompt on stdin (`-`), never asking for approval since nobody can answer; `exec resume` takes
// neither `-C` nor `-s`, so the folder comes from the process cwd and the sandbox from `-c`.
export function agentArgs(input: Pick<AgentStart, 'agent' | 'cwd' | 'access' | 'resume' | 'appendSystemPrompt' | 'readDirs'>): string[] {
  if (input.agent === 'claude') {
    return [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      input.access === 'full' ? 'bypassPermissions' : 'auto',
      ...(input.appendSystemPrompt ? ['--append-system-prompt', input.appendSystemPrompt] : []),
      // `--add-dir=<folder>` keeps the variadic option from taking the next argument as a folder.
      ...(input.readDirs ?? []).map((folder) => `--add-dir=${folder}`),
      ...(input.resume ? ['--resume', input.resume] : [])
    ]
  }
  const sandbox = input.access === 'full' ? 'danger-full-access' : 'workspace-write'
  if (input.resume) {
    return [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
      '-c',
      `sandbox_mode="${sandbox}"`,
      input.resume,
      '-'
    ]
  }
  return ['exec', '--json', '-C', input.cwd, '--skip-git-repo-check', '-s', sandbox, '-c', 'approval_policy="never"', '-']
}

// Only the last line of stderr reaches the user, with anything key-shaped removed.
function stderrError(tail: string): string | null {
  const line = tail
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
  if (!line) return null
  return oneLine(redact(line), AGENT_LIMITS.error)
}
export { redact }

type Active = {
  run: AgentRun
  key: string
  child: ChildProcess
  stream: StreamState
  onUpdate: (run: AgentRun) => void
  stop: 'cancelled' | 'timeout' | null
  stderr: string
  buffer: string
  skipping: boolean
  lastEmit: number
  emitTimer: NodeJS.Timeout | null
  timeout: NodeJS.Timeout
  ended: Promise<void>
  finish: () => void
  // Windows: the event that asks the run's job host to end its job.
  stopEvent: string | null
}
const windows = process.platform === 'win32'
const QUIT_WAIT = 60_000

// Runs coding-agent CLIs as child processes: one run per project folder, a few at once. Each run
// is its own process group so cancelling also ends the commands the agent started (on Windows,
// its job: the job host is asked to end it, orphans.ts).
export class AgentRunner {
  private readonly active = new Map<string, Active>()
  // A run's processes end with it: what the agent left running (a server, a watcher) is stopped
  // when the run ends, and Quit waits for that.
  private readonly ending = new Set<Promise<void>>()
  // Project folders whose last run is still ending: a new run there waits until it has.
  private readonly closing = new Set<string>()
  private readonly options: Required<AgentRunnerOptions>

  constructor(options: AgentRunnerOptions) {
    this.options = {
      env: () => ({ ...process.env }),
      timeoutMs: 60 * 60_000,
      graceMs: 5000,
      throttleMs: 250,
      maxRuns: 3,
      reaped: () => {},
      ...options
    }
  }

  start(input: AgentStart, onUpdate: (run: AgentRun) => void): AgentRun {
    if (!input.id || this.active.has(input.id)) throw new AgentRunError('duplicate', 'This task is already running')
    if (!input.prompt.trim() || input.prompt.length > MAX_PROMPT) throw new AgentRunError('input', 'The task is empty or too long')
    if (input.resume !== undefined && !SESSION_ID.test(input.resume)) throw new AgentRunError('input', 'Invalid session')
    if (input.readDirs?.some((folder) => !isAbsolute(folder))) throw new AgentRunError('input', 'Invalid folder')
    let key: string
    try {
      if (!isAbsolute(input.cwd) || !statSync(input.cwd).isDirectory()) throw new Error()
      key = realpathSync(input.cwd)
    } catch {
      throw new AgentRunError('folder', 'The project folder does not exist')
    }
    if ([...this.active.values()].some((a) => a.key === key) || this.closing.has(key))
      throw new AgentRunError('busy', 'A task is already running in this project')
    if (this.active.size >= this.options.maxRuns) throw new AgentRunError('limit', 'Too many tasks are running')
    const binary = this.options.binary(input.agent)
    if (!binary) throw new AgentRunError('missing', `${input.agent === 'claude' ? 'Claude Code' : 'Codex'} is not installed`)

    const env = agentEnv(binary, this.options.env())
    const launch = launcher(binary, env)
    if (!launch) throw new AgentRunError('missing', `${input.agent === 'claude' ? 'Claude Code' : 'Codex'} is not installed`)
    const args = [...launch.args, ...agentArgs(input)]
    // Windows: inside its job host, so everything it starts ends with the run (orphans.ts).
    const start = windows ? contained(launch.command, args, env) : { command: launch.command, args, env, stop: null }
    const child = spawn(start.command, start.args, {
      cwd: input.cwd,
      env: start.env,
      detached: !windows,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const run: AgentRun = {
      id: input.id,
      agent: input.agent,
      cwd: input.cwd,
      state: 'running',
      startedAt: Date.now(),
      endedAt: null,
      sessionId: input.resume ?? null,
      summary: '',
      activity: [],
      error: null,
      cost: null
    }
    let finish = (): void => {}
    const ended = new Promise<void>((resolve) => (finish = resolve))
    const active: Active = {
      run,
      key,
      child,
      stream: createStream(input.cwd),
      onUpdate,
      stop: null,
      stderr: '',
      buffer: '',
      skipping: false,
      lastEmit: 0,
      emitTimer: null,
      timeout: setTimeout(() => this.halt(active, 'timeout'), this.options.timeoutMs),
      ended,
      finish,
      stopEvent: start.stop
    }
    this.active.set(input.id, active)

    const read = input.agent === 'claude' ? readClaude : readCodex
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      let changed = false
      let data = chunk
      for (;;) {
        const at = data.indexOf('\n')
        if (at < 0) {
          if (!active.skipping) active.buffer += data
          // A line too large to be worth parsing (a huge tool result) is dropped whole.
          if (active.buffer.length > MAX_LINE) {
            active.buffer = ''
            active.skipping = true
          }
          break
        }
        const line = active.skipping ? '' : active.buffer + data.slice(0, at)
        active.buffer = ''
        active.skipping = false
        data = data.slice(at + 1)
        if (line && read(active.stream, line)) changed = true
      }
      if (changed) this.changed(active)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      active.stderr = (active.stderr + chunk).slice(-4000)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input.prompt)

    let done = false
    const complete = (code: number | null, signal: NodeJS.Signals | null, failure?: string): void => {
      if (done) return
      done = true
      if (active.buffer && !active.skipping) read(active.stream, active.buffer)
      this.complete(active, code, signal, failure)
    }
    child.on('error', () => complete(null, null, `Could not start ${input.agent === 'claude' ? 'Claude Code' : 'Codex'}`))
    // `close` waits for stdout to drain; a process the agent left running can hold the pipe open,
    // so a short while after the agent itself exits its output is considered complete.
    child.on('exit', (code, signal) => setTimeout(() => complete(code, signal), 2000).unref())
    child.on('close', (code, signal) => complete(code, signal))
    return { ...run }
  }

  // The process ID of a run's group leader, while it runs.
  pid(id: string): number | undefined {
    return this.active.get(id)?.child.pid
  }

  cancel(id: string): boolean {
    const active = this.active.get(id)
    if (!active) return false
    this.halt(active, 'cancelled')
    return true
  }

  // Quit: every run stopped and every process it started gone before this resolves. The agent can
  // exit while a command it started ignores SIGTERM, so the group is waited on and killed after
  // the grace period.
  async stopAll(): Promise<void> {
    const all = [...this.active.values()]
    for (const active of all) this.halt(active, 'cancelled')
    const done = Promise.all(all.map((a) => a.ended)).then(() => Promise.all([...this.ending]))
    // Windows: a job whose processes are slow to end (pending I/O) doesn't hold Quit for long.
    // Volplane's exit is itself what its host waits for, and the group stays recorded until the
    // next start sees the host gone.
    if (windows) await Promise.race([done, new Promise((resolve) => setTimeout(resolve, QUIT_WAIT).unref())])
    else await done
  }
  private async reap(pid: number | undefined) {
    if (!pid) return
    const alive = () => {
      try {
        process.kill(-pid, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + this.options.graceMs
    while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
    if (alive())
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // gone meanwhile
      }
  }

  get(id: string): AgentRun | null {
    const active = this.active.get(id)
    return active ? this.snapshot(active) : null
  }

  list(): AgentRun[] {
    return [...this.active.values()].map((a) => this.snapshot(a))
  }

  private halt(active: Active, reason: 'cancelled' | 'timeout'): void {
    if (active.stop) return
    active.stop = reason
    if (windows) return void this.stopHost(active)
    this.signal(active.child, 'SIGTERM')
    setTimeout(() => this.signal(active.child, 'SIGKILL'), this.options.graceMs).unref()
  }
  // Windows: the job host is asked to end its job, again each second until the event is set
  // (the host makes it first thing as it starts), and exits once the job is empty. It is never
  // ended by force: its exit is what shows the task's processes gone.
  private async stopHost(active: Active) {
    const child = active.child
    if (!child.pid || !active.stopEvent) return
    const gone = exited(child)
    const running = () => child.exitCode === null && child.signalCode === null
    while (running() && !(await stopJob(active.stopEvent)))
      await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 1000).unref())])
  }

  private signal(child: ChildProcess, signal: NodeJS.Signals): void {
    if (!child.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // already gone
      }
    }
  }

  // What leaves the runner (to the windows, the stored task list, Volplane AI's tools and
  // notifications), with anything shaped like a secret masked.
  private snapshot(active: Active): AgentRun {
    const { stream, run } = active
    run.sessionId = stream.sessionId ?? run.sessionId
    run.summary = redact(stream.summary)
    run.activity = stream.activity.map(redact)
    run.cost = stream.cost
    if (run.error) run.error = redact(run.error)
    return { ...run, activity: [...run.activity] }
  }

  private changed(active: Active): void {
    if (active.emitTimer) return
    const wait = active.lastEmit + this.options.throttleMs - Date.now()
    if (wait <= 0) return this.emit(active)
    active.emitTimer = setTimeout(() => this.emit(active), wait)
  }

  private emit(active: Active): void {
    if (active.emitTimer) clearTimeout(active.emitTimer)
    active.emitTimer = null
    active.lastEmit = Date.now()
    active.onUpdate(this.snapshot(active))
  }

  private complete(active: Active, code: number | null, signal: NodeJS.Signals | null, failure?: string): void {
    clearTimeout(active.timeout)
    this.active.delete(active.run.id)
    const pid = active.child.pid
    if (pid) {
      // The group is still this run's while anything in it lives, so its ID cannot be reused yet.
      if (!windows)
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          // already gone
        }
      // The project stays taken until everything the run started is gone.
      this.closing.add(active.key)
      // On Windows the job host exits only once its job is empty.
      const reaping = windows ? exited(active.child) : this.reap(pid)
      const ending = reaping.finally(() => {
        this.ending.delete(ending)
        this.closing.delete(active.key)
        this.options.reaped(pid)
      })
      this.ending.add(ending)
    }
    const { stream, run } = active
    const minutes = Math.round(this.options.timeoutMs / 60_000)
    run.endedAt = Date.now()
    if (active.stop === 'cancelled') {
      run.state = 'cancelled'
      run.error = null
    } else if (active.stop === 'timeout') {
      run.state = 'failed'
      run.error = `Stopped after ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
    } else if (stream.outcome === 'completed') {
      run.state = 'completed'
      run.error = null
    } else {
      run.state = 'failed'
      run.error =
        failure ??
        stream.error ??
        stderrError(active.stderr) ??
        (code ? `Exited with code ${code}` : signal ? `Ended by ${signal}` : 'Ended without a result')
    }
    this.emit(active)
    active.finish()
  }
}

const exited = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once('exit', () => resolve())
  })
