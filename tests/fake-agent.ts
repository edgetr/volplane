import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import type { CodingAgents } from '../src/main/agents'

// A stand-in for Claude Code that a coding task can run: a node script started through a shell
// script (macOS) or an npm-style shim (Windows), as the real CLI is. It records each run's
// arguments, folder and prompt, then answers as Claude Code's stream does, carrying on the session
// it was asked to resume. While `hold` is set it waits, as a task still working. Nothing real is
// detected or run.
export function fakeAgent(root: string) {
  const record = join(root, 'record')
  mkdirSync(record, { recursive: true })
  const script = join(root, 'fake-agent.js')
  writeFileSync(
    script,
    [
      "const fs = require('fs'), path = require('path')",
      'const args = process.argv.slice(2), record = process.env.FAKE_RECORD',
      "let prompt = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (chunk) => (prompt += chunk))",
      "process.stdin.on('end', () => {",
      "  const at = args.indexOf('--resume')",
      "  const session = at >= 0 ? args[at + 1] : 's-' + process.pid",
      "  fs.appendFileSync(path.join(record, 'runs'), JSON.stringify({ args, cwd: process.cwd(), prompt }) + '\\n')",
      "  const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n')",
      '  const done = () => {',
      "    say({ type: 'system', subtype: 'init', session_id: session })",
      "    say({ type: 'result', subtype: 'success', is_error: false, result: 'Checked it.', session_id: session })",
      '  }',
      "  const wait = () => (fs.existsSync(path.join(record, 'hold')) ? setTimeout(wait, 20) : done())",
      '  wait()',
      '})'
    ].join('\n')
  )
  let bin: string
  if (process.platform === 'win32') {
    bin = join(root, 'claude.cmd')
    writeFileSync(bin, '@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\fake-agent.js" %*\r\n')
  } else {
    bin = join(root, 'claude')
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(bin, 0o755)
  }
  const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`, FAKE_RECORD: record }
  return {
    // Every run so far, oldest first.
    runs: () =>
      existsSync(join(record, 'runs'))
        ? readFileSync(join(record, 'runs'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { args: string[]; cwd: string; prompt: string })
        : [],
    hold: (on: boolean) => (on ? writeFileSync(join(record, 'hold'), '') : rmSync(join(record, 'hold'), { force: true })),
    // Makes the owner take the fake as the installed Claude Code.
    install: (agents: CodingAgents) =>
      Object.assign(agents as unknown as Record<string, unknown>, {
        installs: { claude: { agent: 'claude', path: bin, version: '1.0.0' }, codex: null },
        detectedAt: Date.now(),
        env
      }),
    // Until a task's processes are gone and its folder released, as a run's cleanup waits for.
    settled: async (agents: CodingAgents) => {
      const held = (agents as unknown as { held: Map<string, number> }).held
      for (let i = 0; i < 400 && held.size; i++) await new Promise((resolve) => setTimeout(resolve, 25))
      await agents.clean()
    }
  }
}
