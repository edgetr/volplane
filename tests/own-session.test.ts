import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { expect, it } from 'vitest'
import { runFile } from '../src/main/own-session'

// A path in the lists below, with / on every system.
const named = (from: string, file: string) => relative(from, file).split(sep).join('/')
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : /\.ts$/.test(name) ? [path] : []
  })

// Every program main starts, by where it is started. A new one fails this until it is placed: on
// macOS in a session of its own (runFile, or spawn with detached), the keychain helper alone in
// Volplane's, Windows-only programs as they were (own-session.ts says why).
it('every program Volplane starts runs in a session of its own, but the keychain helper', () => {
  const calls = files('src/main').flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .flatMap((line) => [...line.matchAll(/\b(spawn|spawnSync|execFile|execFileSync|execSync|fork)\(([^,)]*)/g)])
      .map((call) => `${named('src/main', file)}: ${call[1]}(${call[2]})`)
  )
  expect(calls).toEqual([
    'agents/detect.ts: spawn(shell)',
    'agents/orphans.ts: execFile(powershell()',
    'agents/orphans.ts: execFile(powershell()',
    'agents/runner.ts: spawn(start.command)',
    'auth/keychain.ts: spawnSync(helper)',
    'desktop.ts: execFile(reg)',
    'own-session.ts: execFile(command)',
    'own-session.ts: spawn(command)'
  ])
  // Those that run on macOS other than the helper ask for a session of their own.
  for (const file of ['agents/detect.ts', 'agents/runner.ts', 'own-session.ts'])
    expect(readFileSync(join('src/main', file), 'utf8')).toMatch(/detached: (true|!windows)/)
})

// The same for what main runs from node_modules: the packages its code imports (bundled into
// out/main, or kept external like SQLite) and theirs. A library's child runs in Volplane's session,
// so on macOS it may only be a system program found on the PATH main pins (pinPath in startup.ts); a
// new call site fails this until it is placed.
it('every program a library main loads can start is known, and on macOS only a system program on the pinned PATH', () => {
  const root = 'node_modules'
  const manifest = (name: string) => JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  const loaded = new Set<string>()
  const visit = (name: string) => {
    if (loaded.has(name)) return
    try {
      statSync(join(root, name, 'package.json'))
    } catch {
      return // optional, not installed here
    }
    loaded.add(name)
    for (const dependency of Object.keys(manifest(name).dependencies ?? {})) visit(dependency)
  }
  const imported = new Set(
    ['src/main', 'src/data', 'src/shared']
      .flatMap(files)
      .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'".][^'"]*)['"]/g)])
      .map(([, specifier]) => specifier!.split('/').slice(0, specifier!.startsWith('@') ? 2 : 1).join('/'))
      .filter((name) => !name.startsWith('node:') && name !== 'electron')
  )
  for (const dependency of [...imported, ...Object.keys((JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> }).dependencies)]) visit(dependency)
  // Main's mail, update and HTML libraries are among them, so the list below says something.
  for (const name of ['better-sqlite3', 'electron-updater', 'mailparser', 'nodemailer', 'sanitize-html']) expect(loaded).toContain(name)
  const scripts = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (name === 'node_modules') return []
      return statSync(path).isDirectory() ? scripts(path) : /\.(c|m)?js$/.test(name) ? [path] : []
    })
  const calls = [...loaded]
    .sort()
    .flatMap((name) => scripts(join(root, name)))
    .flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      if (!text.includes('child_process')) return []
      return [...text.matchAll(/\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\)?\(([\w."'.-]*)/g)].map(
        (call) => `${named(root, file)}: ${call[1]}(${(call[2] ?? '').trim()})`
      )
    })
  expect(calls).toEqual([
    // Linux only.
    'electron-updater/out/AppImageUpdater.js: execFileSync("mv")',
    'electron-updater/out/AppImageUpdater.js: execFileSync(destination)',
    // The Windows and Linux installers' runs.
    'electron-updater/out/BaseUpdater.js: spawnSync(cmd)',
    'electron-updater/out/BaseUpdater.js: spawn(cmd)',
    // macOS, when an update downloads: /usr/bin/sysctl and /usr/bin/uname on the pinned PATH.
    'electron-updater/out/MacUpdater.js: execFileSync("sysctl")',
    'electron-updater/out/MacUpdater.js: execFileSync("uname")',
    // Windows only.
    'electron-updater/out/windowsExecutableCodeSignatureVerifier.js: execFile(...preparePowerShellExec)',
    'electron-updater/out/windowsExecutableCodeSignatureVerifier.js: execFileSync(...preparePowerShellExec)',
    // Build tools of node-addon-api, which main never loads.
    'node-addon-api/tools/check-napi.js: spawn(command)',
    'node-addon-api/tools/clang-format.js: spawn()'
  ])
})

it.runIf(process.platform !== 'win32')('runFile starts a program in a session of its own and ends all it started on a timeout', async () => {
  const run = (args: string[], options = {}) =>
    new Promise<{ code: unknown; stdout: string }>((done) =>
      runFile('/bin/sh', args, options, (error, stdout) => done({ code: error?.code ?? null, stdout }))
    )
  // Its own process group, which only a new session gives a child here (macOS's ps shows no session).
  const own = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim())
  const child = await run(['-c', 'echo $$ $(ps -o pgid= -p $$)'])
  expect(child.code).toBeNull()
  const [pid, group] = child.stdout.trim().split(/\s+/).map(Number)
  expect(group).toBe(pid)
  expect(group).not.toBe(own)
  expect((await run(['-c', 'exit 7'])).code).toBe(7)
  expect((await run(['-c', 'yes'], { maxBuffer: 1000 })).code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
  // A grandchild ends with it: the whole group is signalled.
  const started = Date.now()
  const slow = await run(['-c', 'sleep 30 & echo $!; wait'], { timeout: 300 })
  expect(slow.code).toBe('ETIMEDOUT')
  expect(Date.now() - started).toBeLessThan(5000)
  const grandchild = Number(slow.stdout.trim())
  await new Promise((done) => setTimeout(done, 100))
  expect(() => process.kill(grandchild, 0)).toThrow()
})
