// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexConfigProjects, escapeToml, importToCodex, listProjects, networkPath, trustInCodex } from '../src/main/agents/projects'
import { AgentRunError, AgentRunner, agentArgs, redact } from '../src/main/agents/runner'
import { contained, endGroup, processStart, quoteArg, survivors } from '../src/main/agents/orphans'
import { execFileSync, spawn } from 'node:child_process'
import { createStream, readClaude, readCodex } from '../src/main/agents/stream'
import { defaultAgentSettings, type AgentRun, type AgentTask } from '../src/main/agents/types'
import type { AgentStartInput } from '../src/main/agents'
import { fakeAgent } from './fake-agent'

// The runner's POSIX tests use shell scripts, process groups and /bin/ps; Windows has its own below.
const posix = process.platform !== 'win32'

const lines = (state: ReturnType<typeof createStream>, read: typeof readClaude, input: unknown[]): void => {
  for (const line of input) read(state, typeof line === 'string' ? line : JSON.stringify(line))
}

describe('Claude stream', () => {
  it('reads session, activity, summary and cost, skipping malformed and unknown lines', () => {
    const state = createStream('/p')
    lines(state, readClaude, [
      { type: 'system', subtype: 'init', session_id: 's-1', cwd: '/p', tools: ['Bash'] },
      'not json',
      '{"type":"assistant","message":',
      { type: 'stream_event', event: {} },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Looking at the bug.' },
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/p/src/x.ts' } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test\n  -- --silent' } },
            { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/elsewhere/y.ts' } }
          ]
        }
      },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Fixed the crash in x.ts.',
        session_id: 's-1',
        total_cost_usd: 0.42,
        duration_ms: 1000,
        num_turns: 3
      }
    ])
    expect(state).toMatchObject({ sessionId: 's-1', summary: 'Fixed the crash in x.ts.', cost: 0.42, outcome: 'completed', error: null })
    expect(state.activity).toEqual([`Edited ${join('src', 'x.ts')}`, 'Ran npm test -- --silent', 'Read /elsewhere/y.ts'])
  })

  it('reports a failed result', () => {
    const state = createStream('/p')
    lines(state, readClaude, [{ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's-2', total_cost_usd: 1.5 }])
    expect(state).toMatchObject({ outcome: 'failed', error: 'error_max_turns', sessionId: 's-2', cost: 1.5 })
    const api = createStream('/p')
    lines(api, readClaude, [{ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded' }])
    expect(api).toMatchObject({ outcome: 'failed', error: 'API Error: 529 overloaded' })
  })

  it('keeps only the newest activity', () => {
    const state = createStream('/p')
    for (let i = 0; i < 25; i++)
      readClaude(state, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `c${i}` } }] } }))
    expect(state.activity).toHaveLength(20)
    expect(state.activity.at(-1)).toBe('Ran c24')
  })
})

describe('Codex stream', () => {
  it('reads thread, items and completion', () => {
    const state = createStream('/p')
    lines(state, readCodex, [
      { type: 'thread.started', thread_id: 'th-1' },
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'i0', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", status: 'in_progress' } },
      '{broken',
      { type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", exit_code: 1, status: 'failed' } },
      { type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'thinking' } },
      {
        type: 'item.completed',
        item: { id: 'i2', type: 'file_change', status: 'completed', changes: [{ path: '/p/a.ts', kind: 'add' }, { path: '/p/b.ts', kind: 'update' }] }
      },
      { type: 'item.completed', item: { id: 'i3', type: 'mystery' } },
      { type: 'error', message: 'Reconnecting... 1/5' },
      { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Done: added a.ts.' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }
    ])
    expect(state).toMatchObject({ sessionId: 'th-1', summary: 'Done: added a.ts.', outcome: 'completed', cost: null })
    expect(state.activity).toEqual(['Ran npm test (exit 1)', 'Created a.ts', 'Edited b.ts'])
  })

  it('reports a failed turn', () => {
    const state = createStream('/p')
    lines(state, readCodex, [{ type: 'thread.started', thread_id: 'th-2' }, { type: 'turn.failed', error: { message: 'usage limit reached' } }])
    expect(state).toMatchObject({ outcome: 'failed', error: 'usage limit reached' })
  })
})

describe('agent argv', () => {
  it('builds headless invocations', () => {
    expect(agentArgs({ agent: 'claude', cwd: '/p', access: 'workspace' })).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto'
    ])
    expect(agentArgs({ agent: 'claude', cwd: '/p', access: 'full', resume: 's-1' })).toContain('bypassPermissions')
    // A project task's attachments live outside the project: Claude may read them there.
    expect(agentArgs({ agent: 'claude', cwd: '/p', access: 'workspace', readDirs: ['/t/a'], resume: 's-1' }).slice(-3)).toEqual([
      '--add-dir=/t/a', '--resume', 's-1'
    ])
    expect(agentArgs({ agent: 'codex', cwd: '/p', access: 'workspace' })).toEqual([
      'exec', '--json', '-C', '/p', '--skip-git-repo-check', '-s', 'workspace-write', '-c', 'approval_policy="never"', '-'
    ])
    expect(agentArgs({ agent: 'codex', cwd: '/p', access: 'full', resume: 'th-1' })).toEqual([
      'exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"', 'th-1', '-'
    ])
  })
})

let root = ''
let home = ''
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'volplane-agents-')))
  home = join(root, 'home')
  mkdirSync(home)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('Codex import', () => {
  it('appends a trusted table once, preserving content and escaping the path', async () => {
    // Windows allows neither a quote nor a backslash in a name, but its separators need escaping too.
    const weird = join(home, posix ? 'we"ird\\name' : 'weird name')
    mkdirSync(weird)
    mkdirSync(join(home, '.codex'))
    const original = 'model = "x"\n\n[mcp_servers.a]\ncommand = "a"'
    writeFileSync(join(home, '.codex', 'config.toml'), original)
    expect(await importToCodex(weird, home)).toBe(true)
    expect(await importToCodex(weird, home)).toBe(false)
    const after = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
    expect(after.startsWith(original + '\n')).toBe(true)
    expect(after).toContain('[projects."' + weird.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]\ntrust_level = "trusted"\n')
    expect(codexConfigProjects(after)).toEqual([weird])
  })

  it('recognizes every simple projects form and creates a missing config', async () => {
    expect(
      codexConfigProjects(
        ['projects."/a".trust_level = "trusted"', "[projects.'/b']", '[projects]', '"/c" = { trust_level = "trusted" }', '[[x]]', '"/d" = 1'].join('\n')
      )
    ).toEqual(['/a', '/b', '/c'])
    const dir = join(home, 'p')
    mkdirSync(dir)
    expect(await importToCodex(dir, home)).toBe(true)
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe(`[projects."${escapeToml(dir)}"]\ntrust_level = "trusted"\n`)
  })
})

describe('project discovery', () => {
  it('merges both agents, filters non-projects and sorts by last use', async () => {
    const dirs = ['proj-a', 'proj-b', 'proj-c', '.t3/worktrees/g/t3-1', 'proj-a/.claude/worktrees/w', 'proj-a/.codex/worktrees/w']
    for (const dir of dirs) mkdirSync(join(home, dir), { recursive: true })
    const outside = mkdtempSync(join(root, '..', 'volplane-outside-'))
    try {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [join(home, 'proj-a')]: {}, [join(home, '.t3/worktrees/g/t3-1')]: {}, [join(home, 'gone')]: {}, [home]: {} } })
      )
      const b = join(home, '.claude/projects/-x-proj-b')
      mkdirSync(b, { recursive: true })
      writeFileSync(join(b, 's1.jsonl'), `{"type":"queue-operation"}\n{"type":"user","cwd":${JSON.stringify(join(home, 'proj-b'))}}\n`)
      utimesSync(join(b, 's1.jsonl'), 2000, 2000)
      const wt = join(home, '.claude/projects/-x-wt')
      mkdirSync(wt, { recursive: true })
      writeFileSync(join(wt, 's.jsonl'), JSON.stringify({ cwd: join(home, 'proj-a/.claude/worktrees/w') }) + '\n')
      mkdirSync(join(home, '.codex/sessions/2026/10/23'), { recursive: true })
      writeFileSync(
        join(home, '.codex/config.toml'),
        `[projects."${escapeToml(join(home, 'proj-a'))}"]\ntrust_level = "trusted"\n\n[projects."/"]\ntrust_level = "trusted"\n\n[projects."${escapeToml(outside)}"]\ntrust_level = "trusted"\n`
      )
      const rollout = join(home, '.codex/sessions/2026/10/23/rollout-2026-10-23T10-00-00-abc.jsonl')
      writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'abc', cwd: join(home, 'proj-c') } }) + '\n')
      utimesSync(rollout, 3000, 3000)
      writeFileSync(
        join(home, '.codex/sessions/2026/10/23/rollout-2026-10-23T09-00-00-def.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { cwd: join(home, 'proj-a/.codex/worktrees/w') } }) + '\n'
      )
      const projects = await listProjects(home)
      expect(projects).toEqual([
        { path: join(home, 'proj-c'), name: 'proj-c', agents: ['codex'], lastUsed: 3_000_000 },
        { path: join(home, 'proj-b'), name: 'proj-b', agents: ['claude'], lastUsed: 2_000_000 },
        { path: join(home, 'proj-a'), name: 'proj-a', agents: ['claude', 'codex'] }
      ])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

// Whether a process is gone, allowing launchd a moment to reap a killed orphan.
const gone = async (pid: number) => {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

describe.runIf(posix)('runner', () => {
  const script = (body: string): string => {
    const path = join(root, `fake-${Math.random().toString(36).slice(2)}`)
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_ARGS"\ncat > /dev/null\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  const runner = (binary: string, maxRuns = 3): AgentRunner =>
    new AgentRunner({ binary: () => binary, env: () => ({ ...process.env, FAKE_ARGS: join(root, 'args') }), throttleMs: 10, graceMs: 500, maxRuns })
  const finished = (start: (update: (run: AgentRun) => void) => AgentRun): Promise<AgentRun[]> =>
    new Promise((resolve) => {
      const updates: AgentRun[] = []
      start((run) => {
        updates.push(run)
        if (run.state !== 'running') resolve(updates)
      })
    })

  it('runs a Claude-style CLI to completion', async () => {
    const bin = script(
      [
        `echo '{"type":"system","subtype":"init","session_id":"s-1"}'`,
        `echo 'garbage'`,
        `echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"npm test"}}]}}'`,
        `echo '{"type":"result","subtype":"success","is_error":false,"result":"Fixed it.","session_id":"s-1","total_cost_usd":0.12}'`
      ].join('\n')
    )
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    const updates = await finished((update) =>
      runner(bin).start({ id: 'r1', agent: 'claude', cwd, prompt: 'Fix the bug', access: 'workspace' }, update)
    )
    expect(updates.at(-1)).toMatchObject({ state: 'completed', sessionId: 's-1', summary: 'Fixed it.', activity: ['Ran npm test'], cost: 0.12, error: null })
    expect(readFileSync(join(root, 'args'), 'utf8').trim().split('\n')).toEqual(agentArgs({ agent: 'claude', cwd, access: 'workspace' }))
  })

  it('reports a failed Codex-style run and stderr when there is no result', async () => {
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    const failed = script(`echo '{"type":"thread.started","thread_id":"th-1"}'\necho '{"type":"turn.failed","error":{"message":"usage limit reached"}}'\nexit 1`)
    expect((await finished((u) => runner(failed).start({ id: 'f', agent: 'codex', cwd, prompt: 'x', access: 'full' }, u))).at(-1)).toMatchObject({
      state: 'failed',
      sessionId: 'th-1',
      error: 'usage limit reached'
    })
    const crashed = script(`echo 'boom: token sk-abcdefghijklmnop' >&2\nexit 2`)
    const last = (await finished((u) => runner(crashed).start({ id: 'c', agent: 'codex', cwd, prompt: 'x', access: 'workspace' }, u))).at(-1)
    expect(last?.state).toBe('failed')
    expect(last?.error).not.toContain('sk-abcdefghijklmnop')
  })

  it('holds one run per project, a global cap, and cancels the whole process group', async () => {
    const bin = script(`echo '{"type":"system","subtype":"init","session_id":"s-9"}'\nsleep 30\necho never`)
    const a = join(root, 'a')
    const b = join(root, 'b')
    mkdirSync(a)
    mkdirSync(b)
    const agents = runner(bin, 1)
    // Cancelled once the agent has said its session, not after a fixed wait a busy machine outlasts.
    let said!: () => void
    const session = new Promise<void>((resolve) => (said = resolve))
    const done = finished((u) =>
      agents.start({ id: 'one', agent: 'claude', cwd: a, prompt: 'x', access: 'workspace' }, (run) => {
        if (run.sessionId) said()
        u(run)
      })
    )
    expect(() => agents.start({ id: 'two', agent: 'claude', cwd: a + '/', prompt: 'x', access: 'workspace' }, () => {})).toThrow(AgentRunError)
    expect(() => agents.start({ id: 'three', agent: 'claude', cwd: b, prompt: 'x', access: 'workspace' }, () => {})).toThrow(/Too many/)
    expect(() => runner(bin).start({ id: 'x', agent: 'claude', cwd: join(root, 'missing'), prompt: 'x', access: 'workspace' }, () => {})).toThrow(
      AgentRunError
    )
    await session
    const started = Date.now()
    expect(agents.cancel('one')).toBe(true)
    const last = (await done).at(-1)
    expect(Date.now() - started).toBeLessThan(8000)
    expect(last).toMatchObject({ state: 'cancelled', sessionId: 's-9', error: null })
    expect(agents.list()).toEqual([])
  })

  it('Quit leaves no process the agent started, even one that ignores SIGTERM', async () => {
    const marker = join(root, `stubborn-${Date.now()}`)
    // The agent starts a command that ignores SIGTERM, then waits; SIGTERM ends the agent only.
    const binary = script(`(trap '' TERM; exec sleep 30) &\necho $! > "${marker}"\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done`)
    // A grace period longer than the wait for the agent's own exit, as in the app.
    const owner = new AgentRunner({ binary: () => binary, env: () => ({ ...process.env, FAKE_ARGS: join(root, 'args') }), throttleMs: 10, graceMs: 3000 })
    owner.start({ id: 'q', agent: 'claude', cwd: root, prompt: 'go', access: 'workspace' }, () => {})
    for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 20))
    const child = Number(readFileSync(marker, 'utf8'))
    await owner.stopAll()
    expect(await gone(child)).toBe(true)
  }, 15000)

  it('a command a finished task left running ends with it, before Quit completes', async () => {
    const marker = join(root, `left-${Date.now()}`)
    const binary = script(`(trap '' TERM; exec sleep 30) &\necho $! > "${marker}"\necho '{"type":"result","subtype":"success","is_error":false,"result":"done"}'\nexit 0`)
    const owner = new AgentRunner({ binary: () => binary, env: () => ({ ...process.env, FAKE_ARGS: join(root, 'args') }), throttleMs: 10, graceMs: 300 })
    await finished((update) => owner.start({ id: 'left', agent: 'claude', cwd: root, prompt: 'go', access: 'workspace' }, update))
    const child = Number(readFileSync(marker, 'utf8'))
    // The project stays taken while what the finished task started is still being stopped.
    expect(() => owner.start({ id: 'next', agent: 'claude', cwd: root, prompt: 'go', access: 'workspace' }, () => {})).toThrow(/already running/)
    await owner.stopAll()
    expect(await gone(child)).toBe(true)
  }, 15000)
})

// Windows: the fake CLI is an npm-style .cmd shim around a node script, as Codex installs, so the
// runner reads the shim and starts node itself; the agent's descendants stand in for a process group.
describe.runIf(!posix)('Windows runner', () => {
  const env = () => ({ ...process.env, PATH: `${dirname(process.execPath)};${process.env.PATH ?? ''}`, FAKE_ARGS: join(root, 'args') })
  const shim = (body: string): string => {
    const name = `fake-${Math.random().toString(36).slice(2)}`
    writeFileSync(
      join(root, `${name}.js`),
      `const fs = require('fs'), { spawn } = require('child_process')\nfs.writeFileSync(process.env.FAKE_ARGS, process.argv.slice(2).join('\\n'))\nconst say = (line) => process.stdout.write(JSON.stringify(line) + '\\n')\nprocess.stdin.resume()\nprocess.stdin.on('end', () => {\n${body}\n})\n`
    )
    const path = join(root, `${name}.cmd`)
    writeFileSync(path, `@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\${name}.js" %*\r\n`)
    return path
  }
  // Starts a process that keeps running and records its ID, as a dev server an agent started would.
  const leave = (marker: string) =>
    `const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(marker)}, String(left.pid))`
  const finished = (start: (update: (run: AgentRun) => void) => AgentRun): Promise<AgentRun[]> =>
    new Promise((resolve) => {
      const updates: AgentRun[] = []
      start((run) => {
        updates.push(run)
        if (run.state !== 'running') resolve(updates)
      })
    })
  const wait = async (marker: string) => {
    for (let i = 0; i < 200 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    return Number(readFileSync(marker, 'utf8'))
  }

  it('runs a Claude-style CLI through its shim to completion', async () => {
    const bin = shim(
      [
        `say({ type: 'system', subtype: 'init', session_id: 's-1' })`,
        `say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } })`,
        `say({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed it.', session_id: 's-1', total_cost_usd: 0.12 })`
      ].join('\n')
    )
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    const runner = new AgentRunner({ binary: () => bin, env, throttleMs: 10, graceMs: 500 })
    const updates = await finished((update) => runner.start({ id: 'r1', agent: 'claude', cwd, prompt: 'Fix the bug', access: 'workspace' }, update))
    expect(updates.at(-1)).toMatchObject({ state: 'completed', sessionId: 's-1', summary: 'Fixed it.', activity: ['Ran npm test'], cost: 0.12, error: null })
    expect(readFileSync(join(root, 'args'), 'utf8').split('\n')).toEqual(agentArgs({ agent: 'claude', cwd, access: 'workspace' }))
    await runner.stopAll()
  }, 30000)

  it('cancelling ends the agent and everything it started', async () => {
    const marker = join(root, `tree-${Date.now()}`)
    const bin = shim(`say({ type: 'system', subtype: 'init', session_id: 's-9' })\n${leave(marker)}\nsetInterval(() => {}, 1000)`)
    const runner = new AgentRunner({ binary: () => bin, env, throttleMs: 10, graceMs: 500 })
    const done = finished((u) => runner.start({ id: 'one', agent: 'claude', cwd: root, prompt: 'x', access: 'workspace' }, u))
    const child = await wait(marker)
    expect(runner.cancel('one')).toBe(true)
    expect((await done).at(-1)).toMatchObject({ state: 'cancelled', sessionId: 's-9' })
    await runner.stopAll()
    expect(await gone(child)).toBe(true)
    // Confirmed gone: the project is free again at once.
    const again = shim(`say({ type: 'result', subtype: 'success', is_error: false, result: 'done' })`)
    const next = new AgentRunner({ binary: () => again, env, throttleMs: 10, graceMs: 500 })
    expect((await finished((u) => next.start({ id: 'two', agent: 'claude', cwd: root, prompt: 'x', access: 'workspace' }, u))).at(-1)).toMatchObject({ state: 'completed' })
  }, 60000)

  it('what a finished task left running ends with it, before Quit completes', async () => {
    const marker = join(root, `left-${Date.now()}`)
    const bin = shim(`${leave(marker)}\nsay({ type: 'result', subtype: 'success', is_error: false, result: 'done' })\nsetTimeout(() => process.exit(0), 200)`)
    const runner = new AgentRunner({ binary: () => bin, env, throttleMs: 10, graceMs: 500 })
    await finished((update) => runner.start({ id: 'left', agent: 'claude', cwd: root, prompt: 'go', access: 'workspace' }, update))
    const child = await wait(marker)
    await runner.stopAll()
    expect(await gone(child)).toBe(true)
  }, 60000)
  it('a process whose parent exited at once still ends with the task', async () => {
    const marker = join(root, `orphan-${Date.now()}`)
    // A shell-like middle process starts a server and exits at once, while the agent still runs.
    const middle = `const { spawn } = require('child_process'), fs = require('fs'); const s = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(marker)}, String(s.pid)); process.exit(0)`
    const bin = shim(`spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { stdio: 'ignore' })\nsetTimeout(() => { say({ type: 'result', subtype: 'success', is_error: false, result: 'done' }); process.exit(0) }, 1500)`)
    const runner = new AgentRunner({ binary: () => bin, env, throttleMs: 10, graceMs: 500 })
    await finished((update) => runner.start({ id: 'orphan', agent: 'claude', cwd: root, prompt: 'go', access: 'workspace' }, update))
    const server = await wait(marker)
    await runner.stopAll()
    expect(await gone(server)).toBe(true)
  }, 60000)

  it('the job ends when Volplane does, even without being asked', async () => {
    const marker = join(root, `owner-${Date.now()}`)
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const script = join(root, `owned-${Date.now()}.js`)
    writeFileSync(script, `const { spawn } = require('child_process'); const s = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(marker)}, String(s.pid)); setInterval(() => {}, 1000)`)
    const start = contained(process.execPath, [script], process.env)
    const host = spawn(start.command, start.args, { env: { ...start.env, VOLPLANE_JOB_OWNER: String(owner.pid) }, windowsHide: true, stdio: 'ignore' })
    const exitedHost = new Promise((resolve) => host.once('exit', resolve))
    const server = await wait(marker)
    owner.kill()
    await exitedHost
    expect(await gone(server)).toBe(true)
  }, 60000)

  it('arguments reach the agent through its job exactly', async () => {
    const bin = shim(`say({ type: 'result', subtype: 'success', is_error: false, result: 'done' })`)
    const prompt = 'Say "hi" to C:\\Users\\x\\ and\ttabs\nnext line \\"quoted\\" end\\'
    const runner = new AgentRunner({ binary: () => bin, env, throttleMs: 10, graceMs: 500 })
    const updates = await finished((update) =>
      runner.start({ id: 'args', agent: 'claude', cwd: root, prompt: 'go', access: 'full', appendSystemPrompt: prompt }, update)
    )
    expect(updates.at(-1)).toMatchObject({ state: 'completed' })
    expect(readFileSync(join(root, 'args'), 'utf8')).toBe(agentArgs({ agent: 'claude', cwd: root, access: 'full', appendSystemPrompt: prompt }).join('\n'))
    await runner.stopAll()
  }, 30000)
})

it('a Windows command line is quoted as the C runtime reads it back', () => {
  expect(quoteArg('plain')).toBe('plain')
  expect(quoteArg('')).toBe('""')
  expect(quoteArg('C:\\Program Files\\node.exe')).toBe('"C:\\Program Files\\node.exe"')
  expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""')
  expect(quoteArg('ends\\ with slash\\')).toBe('"ends\\ with slash\\\\"')
  expect(quoteArg('a\\"b c')).toBe('"a\\\\\\"b c"')
})

it('secrets in an agent’s commands and errors are masked before they leave the runner', () => {
  const masked = redact('Ran curl -H "Authorization: Bearer abc.def-123456" https://x --token=hunter2 && export OPENAI_KEY=sk-proj-abcdef123456 ghp_abcdefghij1234567890')
  for (const secret of ['abc.def-123456', 'hunter2', 'sk-proj-abcdef123456', 'ghp_abcdefghij1234567890']) expect(masked).not.toContain(secret)
  expect(masked).toContain('Ran curl')
  const json = redact(`Ran curl -d '{"password":"sample-pass-42","user":"ali"}' && echo {'api_key': 'k1'} "client_secret"= "s3"`)
  for (const secret of ['sample-pass-42', 'k1', 's3']) expect(json).not.toContain(secret)
  expect(json).toContain('"user":"ali"')
})

it("the keychain password's shape is masked wherever it stands; paths, URLs and names stay", () => {
  // 16 random bytes in base64: 22 characters and "==".
  for (let i = 0; i < 200; i++) {
    const secret = randomBytes(16).toString('base64')
    expect(redact(`Error: ${secret}`)).toBe('Error: …')
    expect(redact(`"${secret}"`)).toBe('"…"')
    expect(redact(`KEY=${secret}`)).toBe('KEY=…')
  }
  // What a user reads from a run stays as it was printed.
  for (const plain of [
    'src/renderer/components/MessageListVirtualized2.tsx',
    'https://github.com/edgetr/Glide/pull/57/files',
    'useKeyboardShortcuts2024Handler',
    'claude 2.1.0 failed in /Users/someone/Projects/app: permission denied',
    'Xk3pQ9vT2mLr8sWz1aBc',
    '/Users/someone/Library/Application Support/Volplane/agent-tasks/a1b2c3/attachments/report.pdf'
  ])
    expect(redact(plain), plain).toBe(plain)
  // Long opaque runs stay masked, as before: a commit hash, a UUID, a long key.
  expect(redact('at 3f9c2a7e1b4d5c6a8e9f0a1b2c3d4e5f6a7b8c9d')).toBe('at …')
  expect(redact('task 123e4567-e89b-12d3-a456-426614174000 ended')).toBe('task … ended')
  // Part of a longer run is not the password's shape.
  expect(redact('AAAAAAAAAAAAAAAAAAAAAA==x')).toBe('AAAAAAAAAAAAAAAAAAAAAA==x')
})

it('Import trusts a folder Codex lists as untrusted, changing nothing else', () => {
  const config = 'model = "o5"\n\n[projects."/work/app"]\ntrust_level = "untrusted"\nnote = "keep"\n\n[projects."/work/site"]\ntrust_level = "untrusted"\n'
  const next = trustInCodex(config, '/work/app')!
  expect(next).toBe(config.replace('trust_level = "untrusted"\nnote', 'trust_level = "trusted"\nnote'))
  expect(trustInCodex(next, '/work/app')).toBeNull()
  expect(trustInCodex('[projects."/work/app"]\nnote = "x"\n', '/work/app')).toBe('[projects."/work/app"]\ntrust_level = "trusted"\nnote = "x"\n')
  expect(() => trustInCodex('[projects]\n"/work/app" = { trust_level = "untrusted" }\n', '/work/app')).toThrow()
  // A quoted key is the same key: it is changed in place, never added twice.
  expect(trustInCodex('[projects."/work/app"]\n"trust_level" = "untrusted"\n', '/work/app')).toBe('[projects."/work/app"]\ntrust_level = "trusted"\n')
  expect(() => trustInCodex('[projects."/work/app"]\ntrust_level.x = 1\n', '/work/app')).toThrow()
})

it.runIf(posix)('a process group a crash left behind is ended on the next start, and only when it is the recorded one', async () => {
  const child = spawn('/bin/sh', ['-c', "trap '' TERM; sleep 30"], { detached: true, stdio: 'ignore' })
  child.unref()
  const pid = child.pid!
  const started = await processStart(pid)
  expect(started).toBeTruthy()
  // The same process ID with another start time is someone else's: left alone.
  await endGroup({ pid, started: 'Mon Jan  1 00:00:00 2001' }, 200)
  expect(await gone(pid)).toBe(false)
  await endGroup({ pid, started: started! }, 300)
  expect(await gone(pid)).toBe(true)
}, 15000)

it.runIf(posix)('recovery ends a recorded group whole, including a child it starts after SIGTERM', async () => {
  const child = spawn('/bin/sh', ['-c', "trap '' TERM; sleep 0.5; sleep 60"], { detached: true, stdio: 'ignore' })
  child.unref()
  const pid = child.pid!
  const started = (await processStart(pid))!
  expect(await endGroup({ pid, started }, 1500)).toBe(true)
  expect(await survivors({ pid, started })).toEqual([])
}, 20000)

it('removing an account drops its coding tasks, which hold text from its mail, and leaves other tasks', async () => {
  const { CodingAgents } = await import('../src/main/agents')
  const values = new Map<string, unknown>()
  const run = (id: string) => ({ id, agent: 'claude', cwd: '/work/app', state: 'completed', startedAt: 1, endedAt: 2, sessionId: null, summary: 'Fixed the bug a customer wrote about', activity: [], error: null, cost: null })
  const task = (id: string, accountId: string | null) => ({ run: run(id), project: 'app', task: 'Fix what the mail reports', accountId, chat: null, turn: null, proposal: null })
  values.set('coding-agent-tasks', [task('t1', 'google_gone'), task('t2', 'google_kept'), task('t3', null)])
  const repo = {
    setting: (key: string, parse: (value: unknown) => unknown, fallback: unknown) => values.has(key) ? parse(values.get(key)) : fallback,
    saveSetting: (key: string, value: unknown) => values.set(key, value)
  }
  const published: number[] = []
  const agents = new CodingAgents(repo as never, (view) => published.push(view.tasks.length), () => {})
  agents.forgetAccount('google_gone')
  expect(agents.tasks().map((value) => value.run.id)).toEqual(['t2', 't3'])
  expect(published).toEqual([2])
  // Nothing to drop: nothing is rewritten or published.
  agents.forgetAccount('google_gone')
  expect(published).toEqual([2])
  await agents.stop()
})

// Folders reach the agents' settings only from main: its own folder dialogs and the agents' own
// records. The window may turn things on and off, rename and remove, never name a new folder.
describe('project folders', () => {
  const setup = async () => {
    const { CodingAgents } = await import('../src/main/agents')
    const values = new Map<string, unknown>()
    const repo = {
      setting: (key: string, parse: (value: unknown) => unknown, fallback: unknown) => (values.has(key) ? parse(values.get(key)) : fallback),
      saveSetting: (key: string, value: unknown) => values.set(key, JSON.parse(JSON.stringify(value)))
    }
    const agents = new CodingAgents(repo as never, () => {}, () => {}, { home })
    // Nothing is detected on this computer.
    Object.assign(agents as unknown as Record<string, unknown>, { installs: { claude: null, codex: null }, detectedAt: Date.now() })
    const make = (path: string) => (mkdirSync(path, { recursive: true }), path)
    const picked = make(join(root, 'picked')),
      stranger = make(join(root, 'stranger')),
      known = make(join(home, 'known')),
      bundle = make(join(root, 'Tool.app'))
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [known]: {} } }))
    return { agents, picked, stranger, known, bundle, values }
  }

  it('a network folder an earlier build saved is let go on the next change, not refused', async () => {
    const { agents, picked, values } = await setup()
    await agents.addProject(picked)
    const share = '\\\\server\\share\\app'
    values.set('coding-agents', { ...agents.settings(), projects: [...agents.settings().projects, { path: share, name: 'app', agents: ['claude'] }], projectsFolder: share })
    const view = await agents.save({ ...agents.settings(), projects: agents.settings().projects.map((project) => ({ ...project, name: `${project.name}!` })) })
    expect(view.settings.projects).toEqual([{ path: picked, name: 'picked!', agents: ['claude', 'codex'] }])
    expect(view.settings.projectsFolder).toBeNull()
    await agents.stop()
  })

  it('a window keeps, renames, toggles and removes projects, but a folder it names itself is dropped', async () => {
    const { agents, picked, stranger, known } = await setup()
    await agents.addProject(picked)
    const settings = agents.settings()
    const sent = {
      ...settings,
      agents: { ...settings.agents, claude: { enabled: true, access: 'full' as const } },
      projects: [
        { path: `${picked}${sep}`, name: 'Renamed', agents: ['claude' as const] },
        { path: stranger, name: 'x', agents: ['claude' as const] },
        { path: known, name: 'known', agents: ['codex' as const] }
      ],
      projectsFolder: stranger
    }
    const view = await agents.save(sent)
    expect(view.settings).toEqual({
      agents: { claude: { enabled: true, access: 'full' }, codex: { enabled: false, access: 'workspace' } },
      projects: [
        { path: picked, name: 'Renamed', agents: ['claude'] },
        { path: known, name: 'known', agents: ['codex'] }
      ],
      projectsFolder: null
    })
    // The projects folder comes from main's dialog; a later save may keep or clear it, not move it.
    await agents.setProjectsFolder(picked)
    expect((await agents.save({ ...agents.settings(), projectsFolder: stranger })).settings.projectsFolder).toBe(picked)
    expect((await agents.save({ ...agents.settings(), projectsFolder: null })).settings.projectsFolder).toBeNull()
    // Removed, a folder picked in this session may come back; one never picked may not.
    expect((await agents.save({ ...agents.settings(), projects: [] })).settings.projects).toEqual([])
    const back = await agents.save({ ...agents.settings(), projects: [{ path: picked, name: 'picked', agents: ['claude'] }, { path: stranger, name: 'x', agents: ['claude'] }] })
    expect(back.settings.projects.map((project) => project.path)).toEqual([picked])
    await agents.stop()
  })

  it('Import trusts only a saved or discovered project in Codex', async () => {
    const { agents, stranger, known } = await setup()
    const config = join(home, '.codex', 'config.toml')
    await expect(agents.importProject('codex', stranger)).rejects.toThrow('That project is not in Volplane.')
    expect(existsSync(config)).toBe(false)
    expect(agents.settings().projects).toEqual([])
    await agents.importProject('codex', known)
    expect(codexConfigProjects(readFileSync(config, 'utf8'))).toEqual([known])
    expect(agents.settings().projects).toEqual([{ path: known, name: 'known', agents: ['codex'] }])
    await agents.stop()
  })

  it('a project is opened only as a folder on this computer, never as a package or a network path', async () => {
    const { agents, picked, bundle } = await setup()
    await agents.addProject(picked)
    await agents.addProject(bundle)
    expect(agents.settings().projects.map((project) => project.path)).toEqual([picked, bundle])
    expect(agents.openable(picked)).toBe(true)
    // A package (an .app) would launch rather than open.
    expect(agents.openable(bundle)).toBe(false)
    expect(agents.openable(join(root, 'stranger'))).toBe(false)
    // A network or device path is refused before anything reaches for it.
    for (const path of ['\\\\server\\share\\dir', '//server/share/dir', '\\\\?\\C:\\dir', '\\\\.\\pipe\\x', '\\??\\C:\\dir', '/\\server\\share']) {
      expect(networkPath(path)).toBe(true)
      expect(agents.openable(path)).toBe(false)
    }
    for (const path of ['C:\\Users\\ana\\app', 'C:/Users/ana/app', '/Users/ana/app']) expect(networkPath(path)).toBe(false)
    await expect(agents.addProject('//server/share/dir')).rejects.toThrow(/Choose a folder on/)
    await expect(agents.setProjectsFolder('//server/share/dir')).rejects.toThrow(/Choose a folder on/)
    await agents.stop()
  })
})

// Tasks with no project, and the mail's attachments a task takes along, in Volplane's own task
// folders, run by the fake agent in tests/fake-agent.ts.
describe('task folders', () => {
  const CHAT = '6f0c1a7e-2b3d-4c5e-8f9a-0b1c2d3e4f5a'
  const setup = async (options: { cap?: number } = {}) => {
    const { CodingAgents } = await import('../src/main/agents')
    const fake = fakeAgent(root)
    const project = join(root, 'app')
    mkdirSync(project)
    const tasksFolder = join(root, 'agent-tasks')
    const settings = defaultAgentSettings()
    settings.agents.claude.enabled = true
    settings.projects = [{ path: project, name: 'App', agents: ['claude'] }]
    const values = new Map<string, unknown>([['coding-agents', settings]])
    const chats = new Map([[CHAT, { deleted: false }]])
    const repo = {
      setting: (key: string, parse: (value: unknown) => unknown, fallback: unknown) => (values.has(key) ? parse(values.get(key)) : fallback),
      saveSetting: (key: string, value: unknown) => values.set(key, JSON.parse(JSON.stringify(value))),
      aiChat: (_account: string, id: string) => (chats.has(id) ? { id, ...chats.get(id)! } : null)
    }
    const ended: AgentTask[] = []
    const agents = new CodingAgents(repo as never, () => {}, (task) => ended.push(task), { tasksFolder, ...(options.cap ? { tasksCap: options.cap } : {}) })
    fake.install(agents)
    const base = { agent: 'claude' as const, access: 'workspace' as const, check: () => {}, path: null, task: 'Check it', accountId: 'a', chat: CHAT, turn: null, proposal: null }
    const prompt = (files: { path: string }[]) => `Check ${files.map((file) => file.path).join(' ')}`
    // Starts a task, waits for it to end and its processes to be gone, and returns it as recorded.
    const run = async (input: Partial<AgentStartInput> & { id: string }) => {
      await agents.start({ ...base, prompt, ...input })
      for (let i = 0; i < 400 && !ended.some((task) => task.run.id === input.id); i++) await new Promise((resolve) => setTimeout(resolve, 25))
      await fake.settled(agents)
      return agents.task(input.id)!
    }
    const file = (name: string, text: string) => ({ name, size: Buffer.byteLength(text), read: async () => Buffer.from(text) })
    const age = (id: string, hours: number) =>
      values.set('coding-agent-tasks', (values.get('coding-agent-tasks') as AgentTask[]).map((task) =>
        task.run.id === id ? { ...task, run: { ...task.run, endedAt: Date.now() - hours * 60 * 60_000 } } : task))
    return { agents, fake, project, tasksFolder, chats, base, prompt, run, file, age, values }
  }

  it('a running task’s group is recorded with when it was last seen alive, kept up until the group is reaped', async () => {
    const { agents, fake, base, prompt, values } = await setup()
    type Group = { pid: number; started: string; seen?: number }
    const groups = () => (values.get('coding-agent-groups') ?? []) as Group[]
    const inside = agents as unknown as { beat(): void; heartbeat: unknown }
    const before = Date.now()
    fake.hold(true)
    await agents.start({ ...base, prompt, id: 'live' })
    for (let i = 0; i < 400 && !groups().length; i++) await new Promise((resolve) => setTimeout(resolve, 25))
    expect(groups()).toHaveLength(1)
    expect(groups()[0]!.seen).toBeGreaterThanOrEqual(before)
    expect(inside.heartbeat).toBeTruthy()
    // The heartbeat moves `seen` on for the group this session runs, and leaves others as they were.
    values.set('coding-agent-groups', [{ ...groups()[0]!, seen: 1 }, { pid: 99999, started: 'Mon Jan  1 00:00:00 2001', seen: 5 }])
    const beat = Date.now()
    inside.beat()
    expect(groups()[0]!.seen).toBeGreaterThanOrEqual(beat)
    expect(groups()[1]!.seen).toBe(5)
    values.set('coding-agent-groups', [groups()[0]!])
    fake.hold(false)
    for (let i = 0; i < 400 && agents.task('live')!.run.state === 'running'; i++) await new Promise((resolve) => setTimeout(resolve, 25))
    await fake.settled(agents)
    expect(groups()).toEqual([])
    expect(inside.heartbeat).toBeNull()
    await agents.stop()
  })

  it('a task never starts in a network folder', async () => {
    const { agents, base, prompt } = await setup()
    await expect(agents.start({ ...base, prompt, id: 'share', path: '\\\\server\\share\\app' })).rejects.toThrow(/Choose a project on/)
    await agents.stop()
  })

  it('a task with no project runs in a folder of its own with the mail’s attachments, marked as downloaded, and its follow-up carries on there', async () => {
    const { agents, fake, tasksFolder, run, file } = await setup()
    const first = await run({ id: 'one', files: [file('report.pdf', '%PDF-')] })
    expect(first).toMatchObject({ project: '', workspace: { own: true, removed: false }, files: [{ name: 'report.pdf', size: 5 }] })
    expect(first.run.state).toBe('completed')
    const folder = join(tasksFolder, first.workspace!.id)
    const saved = join(folder, 'attachments', 'report.pdf')
    expect(first.run.cwd).toBe(folder)
    expect(readFileSync(saved, 'utf8')).toBe('%PDF-')
    expect(fake.runs()[0]).toMatchObject({ cwd: realpathSync(folder), prompt: `Check ${saved}` })
    expect(fake.runs()[0]!.args.some((arg) => arg.startsWith('--add-dir'))).toBe(false)
    expect(agents.openable(folder)).toBe(true)
    expect(agents.openable(join(tasksFolder, 'elsewhere'))).toBe(false)
    if (posix) {
      expect(statSync(tasksFolder).mode & 0o777).toBe(0o700)
      expect(statSync(folder).mode & 0o777).toBe(0o700)
      expect(statSync(saved).mode & 0o777).toBe(0o600)
    }
    if (process.platform === 'darwin')
      expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', saved], { encoding: 'utf8' })).toMatch(/^0081;[0-9a-f]+;Volplane;/)
    if (process.platform === 'win32') expect(readFileSync(`${saved}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3')
    // The follow-up resumes the session in the same folder; a second file of that name is kept apart.
    const second = await run({ id: 'two', continues: 'one', resume: first.run.sessionId!, files: [file('report.pdf', 'v2!')] })
    expect(second.run.cwd).toBe(folder)
    expect(second.workspace).toEqual(first.workspace)
    expect(fake.runs()[1]!.args).toEqual(expect.arrayContaining(['--resume', first.run.sessionId!]))
    expect(readFileSync(join(folder, 'attachments', 'report 2.pdf'), 'utf8')).toBe('v2!')
    expect(readFileSync(saved, 'utf8')).toBe('%PDF-')
    await agents.stop()
  })

  it('a task in a project gets its attachments in Volplane’s folder, never in the project, and keeps them for its follow-up', async () => {
    const { agents, fake, project, tasksFolder, run, file } = await setup()
    const first = await run({ id: 'p1', path: project, files: [file('spec.txt', 'spec')] })
    expect(first.run.cwd).toBe(project)
    expect(readdirSync(project)).toEqual([])
    expect(first.workspace).toMatchObject({ own: false, removed: false })
    const attachments = join(tasksFolder, first.workspace!.id, 'attachments')
    expect(readFileSync(join(attachments, 'spec.txt'), 'utf8')).toBe('spec')
    expect(fake.runs()[0]!.args).toContain(`--add-dir=${attachments}`)
    // Not a folder of its own: the window opens projects, not this.
    expect(agents.openable(join(tasksFolder, first.workspace!.id))).toBe(false)
    const next = await run({ id: 'p2', path: project, continues: 'p1', resume: first.run.sessionId! })
    expect(next.workspace?.id).toBe(first.workspace!.id)
    expect(fake.runs()[1]!.args).toEqual(expect.arrayContaining([`--add-dir=${attachments}`, '--resume', first.run.sessionId!]))
    // Without attachments, a task in a project needs no folder of Volplane's.
    const plain = await run({ id: 'p3', path: project })
    expect(plain.workspace).toBeUndefined()
    expect(fake.runs()[2]!.args.some((arg) => arg.startsWith('--add-dir'))).toBe(false)
    expect(readdirSync(project)).toEqual([])
    await agents.stop()
  })

  it('a folder goes a day after its task without a follow-up, or with its chat, never while a task runs there, and nothing outside it goes', async () => {
    const { agents, fake, tasksFolder, chats, base, prompt, run, file, age } = await setup()
    const old = await run({ id: 'old', files: [file('a.txt', 'a')] })
    const recent = await run({ id: 'recent' })
    const oldFolder = join(tasksFolder, old.workspace!.id)
    // A link inside a folder that goes points outside it: only the link goes.
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    symlinkSync(outside, join(oldFolder, 'link'), 'junction')
    // A folder no listed task names goes; one not named as a task folder stays.
    const stray = join(tasksFolder, randomUUID())
    mkdirSync(stray)
    mkdirSync(join(tasksFolder, 'not-a-task'))
    age('old', 25)
    age('recent', 23)
    await agents.clean()
    expect(existsSync(oldFolder)).toBe(false)
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
    expect(existsSync(stray)).toBe(false)
    expect(existsSync(join(tasksFolder, 'not-a-task'))).toBe(true)
    expect(existsSync(join(tasksFolder, recent.workspace!.id))).toBe(true)
    expect(agents.task('old')!.workspace!.removed).toBe(true)
    expect(agents.openable(oldFolder)).toBe(false)
    // Its follow-up has no folder to carry on in.
    await expect(agents.start({ ...base, prompt, id: 'again', continues: 'old', resume: old.run.sessionId! })).rejects.toThrow(/cleaned up/)
    // A task still working keeps its folder though its chat was deleted; the rest of the chat's go.
    fake.hold(true)
    const busy = await agents.start({ ...base, prompt, id: 'busy' })
    chats.set(CHAT, { deleted: true })
    await agents.clean()
    expect(existsSync(join(tasksFolder, busy.workspace!.id))).toBe(true)
    expect(existsSync(join(tasksFolder, recent.workspace!.id))).toBe(false)
    fake.hold(false)
    for (let i = 0; i < 400 && agents.task('busy')!.run.state === 'running'; i++) await new Promise((resolve) => setTimeout(resolve, 25))
    await fake.settled(agents)
    expect(existsSync(join(tasksFolder, busy.workspace!.id))).toBe(false)
    expect(readdirSync(tasksFolder)).toEqual(['not-a-task'])
    await agents.stop()
  })

  it('past the cap on all task folders the oldest finished go first', async () => {
    const { agents, tasksFolder, run, file } = await setup({ cap: 10 })
    const first = await run({ id: 'first', files: [file('a.txt', 'aaaaaa')] })
    const second = await run({ id: 'second', files: [file('b.txt', 'bbbbbb')] })
    expect(existsSync(join(tasksFolder, first.workspace!.id))).toBe(false)
    expect(existsSync(join(tasksFolder, second.workspace!.id))).toBe(true)
    await agents.stop()
  })

  it('a start that fails leaves no folder behind', async () => {
    const { agents, tasksFolder, base, prompt, file } = await setup()
    const failing = { name: 'gone.pdf', size: 5, read: async () => Promise.reject(new Error('Reconnect to load this attachment.')) }
    await expect(agents.start({ ...base, prompt, id: 'f', files: [file('a.txt', 'a'), failing] })).rejects.toThrow()
    expect(readdirSync(tasksFolder)).toEqual([])
    // Bytes other than the card showed are refused before anything runs.
    await expect(agents.start({ ...base, prompt, id: 'g', files: [{ name: 'b.txt', size: 9, read: async () => Buffer.from('b') }] })).rejects.toThrow(/changed/)
    expect(readdirSync(tasksFolder)).toEqual([])
    await agents.stop()
  })
})
