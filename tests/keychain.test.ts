// @vitest-environment node
import { afterAll, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

vi.mock('electron', () => ({ app: {}, safeStorage: {} }))
const { keyFrom, seal, unseal } = await import('../src/main/auth/keychain')

it("reads and writes Electron safeStorage's format with the keychain password", () => {
  // Written by Electron's safeStorage under its mock keychain (password "mock_password").
  const electron = Buffer.from('7631307dcc9c10a387c809190dbcf2595d5e00', 'hex')
  const key = keyFrom('mock_password')
  expect(unseal(key, electron)).toBe('hello volplane')
  expect(seal(key, 'hello volplane').equals(electron)).toBe(true)
  expect(() => unseal(key, Buffer.from('v11abc'))).toThrow('Unknown protected format')
  expect(() => unseal(keyFrom('another'), electron)).toThrow()
})

const shipped = resolve('build/keychain/volplane-keychain')
const scratch = mkdtempSync(join(tmpdir(), 'volplane-keychain-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const darwin = process.platform === 'darwin'

it.runIf(darwin && existsSync(shipped))('the shipped helper answers only Volplane and takes no options', () => {
  // This test process is not a signed Volplane, whatever its environment says.
  expect(spawnSync(shipped, ['read']).status).toBe(3)
  expect(spawnSync(shipped, ['read'], { env: { ...process.env, HOME: scratch } }).status).toBe(3)
  // Nor is a channel that isn't a socket.
  expect(spawnSync(shipped, ['read'], { stdio: ['ignore', 'ignore', 'pipe'] }).status).toBe(3)
  const login = join(process.env.HOME!, 'Library/Keychains/login.keychain-db')
  expect(spawnSync(shipped, ['read', '--keychain', login, '--no-ui']).status).toBe(64)
  expect(spawnSync(shipped, ['read', '--no-ui']).status).toBe(64)
  expect(spawnSync(shipped, ['verify']).status).toBe(64)
})

// The same source built with its test mode: a binary of its own, with a keychain of its own.
const swift = darwin && spawnSync('xcrun', ['--find', 'swiftc']).status === 0
let testHelper: string | null = null
const buildTestHelper = () => {
  if (testHelper) return testHelper
  const helper = join(scratch, 'volplane-keychain-test')
  execFileSync('xcrun', ['swiftc', '-D', 'VOLPLANE_KEYCHAIN_TEST', '-framework', 'Security', '-o', helper, resolve('native/keychain/main.swift')], { stdio: 'ignore' })
  return (testHelper = helper)
}
let keychains = 0
const freshKeychain = () => {
  const keychain = join(scratch, `test-${++keychains}.keychain-db`)
  execFileSync('security', ['create-keychain', '-p', 'test', keychain])
  execFileSync('security', ['unlock-keychain', '-p', 'test', keychain])
  return keychain
}
const NEW = 'Volplane Credentials Key'
const CREDENTIALS = 'Volplane Credentials'
const SAFE_STORAGE = 'Volplane Safe Storage'
// An item made, like Volplane's, by another program. `trusted` lets the test helper read it without
// asking, as the user's one approval does; otherwise macOS would have to ask, which --no-ui refuses
// as it does when the user chooses Deny.
const add = (keychain: string, service: string, password: string, trusted = true) =>
  execFileSync('security', ['add-generic-password', '-s', service, '-a', 'Volplane Key', '-w', password, '-T', trusted ? buildTestHelper() : '/usr/bin/true', keychain])
// Whether an item exists, from its attributes only: reading the password itself would make macOS
// ask, since only the helper may.
const exists = (keychain: string, service: string) =>
  spawnSync('security', ['find-generic-password', '-s', service, '-a', 'Volplane Key', keychain]).status === 0
const run = (keychain: string) => spawnSync(buildTestHelper(), ['read', '--keychain', keychain, '--no-ui'], { encoding: 'utf8' })
const read = (keychain: string) => {
  const result = run(keychain)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}
const items = (keychain: string) => [NEW, CREDENTIALS, SAFE_STORAGE].filter((service) => exists(keychain, service))

it.runIf(swift)(
  'on a new Mac the helper makes one password in its own item and keeps it',
  () => {
    const keychain = freshKeychain()
    const made = read(keychain)
    expect(Buffer.from(made, 'base64')).toHaveLength(16)
    expect(read(keychain)).toBe(made)
    expect(items(keychain)).toEqual([NEW])
    // Even the test build never names a keychain the user's programs use.
    const login = join(process.env.HOME!, 'Library/Keychains/login.keychain-db')
    expect(spawnSync(buildTestHelper(), ['read', '--keychain', login, '--no-ui']).status).toBe(64)
    expect(spawnSync(buildTestHelper(), ['read', '--no-ui']).status).toBe(64)
  },
  120000
)

it.runIf(swift)(
  "the password of 0.5.1 to 1.2.0's helper moves to the new item, unchanged, and its item is deleted",
  () => {
    const keychain = freshKeychain()
    add(keychain, CREDENTIALS, 'earlier-password')
    expect(read(keychain)).toBe('earlier-password')
    expect(items(keychain)).toEqual([NEW])
    expect(read(keychain)).toBe('earlier-password')
  },
  120000
)

it.runIf(swift)(
  'a Mac that never ran 0.5.1 moves the password of 0.5.0 and earlier',
  () => {
    const keychain = freshKeychain()
    add(keychain, SAFE_STORAGE, 'oldest-password')
    expect(read(keychain)).toBe('oldest-password')
    expect(items(keychain)).toEqual([NEW])
  },
  120000
)

it.runIf(swift)(
  'with both earlier items, the newer one moves and both go, whatever the older holds',
  () => {
    const same = freshKeychain()
    add(same, CREDENTIALS, 'earlier-password')
    add(same, SAFE_STORAGE, 'earlier-password')
    expect(read(same)).toBe('earlier-password')
    expect(items(same)).toEqual([NEW])
    const other = freshKeychain()
    add(other, CREDENTIALS, 'earlier-password')
    add(other, SAFE_STORAGE, 'another-password')
    expect(read(other)).toBe('earlier-password')
    expect(items(other)).toEqual([NEW])
  },
  120000
)

it.runIf(swift)(
  'an earlier item the user does not let it read stops the move: nothing is made, nothing deleted',
  () => {
    const keychain = freshKeychain()
    add(keychain, CREDENTIALS, 'earlier-password', false)
    // Not even the older item, though it could be read: it may hold a password no file uses.
    add(keychain, SAFE_STORAGE, 'another-password')
    const result = run(keychain)
    expect(result.status).toBe(4)
    expect(result.stdout).toBe('')
    expect(items(keychain)).toEqual([CREDENTIALS, SAFE_STORAGE])
    // Asked again on the next start, and moved once allowed; then every earlier item goes.
    execFileSync('security', ['delete-generic-password', '-s', CREDENTIALS, keychain], { stdio: 'ignore' })
    add(keychain, CREDENTIALS, 'earlier-password')
    expect(read(keychain)).toBe('earlier-password')
    expect(items(keychain)).toEqual([NEW])
  },
  120000
)

it.runIf(swift)(
  'a move stopped before the earlier item was deleted finishes on the next run, unread',
  () => {
    const keychain = freshKeychain()
    for (const service of [NEW, CREDENTIALS, SAFE_STORAGE]) add(keychain, service, 'moved-password')
    expect(read(keychain)).toBe('moved-password')
    expect(items(keychain)).toEqual([NEW])
    // One macOS would have to ask for (the user allowed the move only once) goes too, unread.
    const asked = freshKeychain()
    add(asked, NEW, 'moved-password')
    add(asked, CREDENTIALS, 'moved-password', false)
    add(asked, SAFE_STORAGE, 'moved-password', false)
    expect(read(asked)).toBe('moved-password')
    expect(items(asked)).toEqual([NEW])
  },
  120000
)

it.runIf(swift)(
  'the new item wins, and an earlier release run again after the move keeps no password',
  () => {
    const keychain = freshKeychain()
    add(keychain, NEW, 'moved-password')
    // Made by an earlier release run again after the move.
    add(keychain, CREDENTIALS, 'another-password', false)
    add(keychain, SAFE_STORAGE, 'a-third-password')
    expect(read(keychain)).toBe('moved-password')
    expect(items(keychain)).toEqual([NEW])
  },
  120000
)

it.runIf(swift)(
  'nothing is deleted unless the new item gave this run its password',
  () => {
    // The new item there but not readable without asking (macOS would ask; --no-ui refuses).
    const keychain = freshKeychain()
    add(keychain, NEW, 'moved-password', false)
    add(keychain, CREDENTIALS, 'moved-password')
    expect(run(keychain).status).toBe(4)
    expect(items(keychain)).toEqual([NEW, CREDENTIALS])
  },
  120000
)

it.runIf(swift)('the test build refuses what it does not know', () => {
  expect(spawnSync(buildTestHelper(), ['read', '--keychain']).status).toBe(64)
  expect(spawnSync(buildTestHelper(), ['read', '--other']).status).toBe(64)
  expect(spawnSync(buildTestHelper(), ['write']).status).toBe(64)
})

// The channel: the password goes down the helper's standard output, whose other end must be its
// parent's alone.
const compile = (name: string, source: string, ...options: string[]) => {
  const file = join(scratch, `${name}.c`)
  writeFileSync(file, source)
  execFileSync('cc', ['-o', join(scratch, name), file, ...options])
  return join(scratch, name)
}
const electron = resolve('node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
it.runIf(swift && existsSync(electron))(
  "Electron's spawnSync gives the helper a channel only Volplane holds",
  () => {
    // Volplane's own call (src/main/auth/keychain.ts), from the Electron it ships with.
    const script = `const r = require('child_process').spawnSync(process.argv[1], ['channel'], { stdio: ['ignore', 'pipe', 'pipe'] }); process.stdout.write(r.status + ':' + r.stdout)`
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    expect(execFileSync(electron, ['-e', script, buildTestHelper()], { env }).toString()).toBe('0:channel ok\n')
  },
  120000
)

// The attack a process ID or audit token alone can't stop: this program makes the channel, forks,
// and execs a "Volplane" in its own place; the child execs the helper with its output on the channel,
// and a grandchild that kept the other end (or got it back from a message in flight) reads it.
const ATTACK = `#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc, char **argv) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return 90;
  if (fork() == 0) {
    usleep(300000);
    if (fork() == 0) {
      close(sv[0]);
      if (strcmp(argv[1], "flight") == 0) {
        int box[2]; char byte = 0, cbuf[CMSG_SPACE(sizeof(int))];
        socketpair(AF_UNIX, SOCK_STREAM, 0, box);
        struct iovec iov = {&byte, 1};
        struct msghdr m = {0};
        m.msg_iov = &iov; m.msg_iovlen = 1; m.msg_control = cbuf; m.msg_controllen = sizeof cbuf;
        struct cmsghdr *c = CMSG_FIRSTHDR(&m);
        c->cmsg_level = SOL_SOCKET; c->cmsg_type = SCM_RIGHTS; c->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(c), &sv[1], sizeof(int));
        sendmsg(box[0], &m, 0);
        close(sv[1]);
        sleep(1);
        recvmsg(box[1], &m, 0);
        memcpy(&sv[1], CMSG_DATA(CMSG_FIRSTHDR(&m)), sizeof(int));
      } else sleep(1);
      char buf[256]; ssize_t n;
      while ((n = read(sv[1], buf, sizeof buf)) > 0) fprintf(stderr, "READ:%.*s", (int)n, buf);
      _exit(0);
    }
    close(sv[1]);
    dup2(sv[0], 1);
    close(sv[0]);
    execv(argv[3], argv + 3);
    _exit(127);
  }
  close(sv[0]);
  if (strcmp(argv[1], "close") == 0) close(sv[1]);
  char *target[] = {argv[2], 0};
  execv(argv[2], target);
  return 91;
}
`
const SLEEPER = `#include <unistd.h>
int main(void) { sleep(2); return 0; }
`
const attack = (target: string, mode: string, ...helper: string[]) =>
  spawnSync(join(scratch, 'attack'), [mode, target, ...helper], { encoding: 'utf8', timeout: 20000 }).stderr

it.runIf(swift)(
  'a program that execs Volplane in its own place never gets what the helper writes',
  () => {
    compile('attack', ATTACK)
    const sleeper = compile('sleeper', SLEEPER)
    for (const mode of ['keep', 'close', 'flight']) {
      const output = attack(sleeper, mode, buildTestHelper(), 'channel')
      expect(output, mode).toContain('Only the caller may hold the other end of the channel.')
      expect(output, mode).not.toContain('READ:')
    }
  },
  120000
)

// A program Volplane starts that execs the helper in its own place: Volplane's child, holding a
// socket Volplane made, but sharing its end or in a session of its own, so refused.
it.runIf(swift)(
  "a program Volplane runs can't take the helper's place",
  async () => {
    const helper = buildTestHelper()
    const pipes = { encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] }
    // spawnSync honours `detached` though its types leave it out.
    const shell = (script: string, detached = false) =>
      spawnSync('/bin/sh', ['-c', script.replaceAll('HELPER', `"${helper}"`)], { ...pipes, ...({ detached } as object) })
    // In Volplane's session, exec'd with nothing else holding its end: the helper itself, as keychain.ts starts it.
    expect(shell('exec HELPER channel').stdout).toBe('channel ok\n')
    // An agent run's `exec volplane-keychain read 1>&2`: its end on standard error too.
    expect(shell('exec HELPER channel 1>&2')).toMatchObject({ status: 3, stdout: '', stderr: 'Only this helper may hold its end of the channel.\n' })
    // A login shell's startup file that keeps a copy of standard output to print more after it.
    expect(shell('(sleep 1) & exec HELPER channel').status).toBe(3)
    // Any program in a session of its own, as Volplane starts every one but the helper.
    expect(shell('exec HELPER channel', true)).toMatchObject({ status: 3, stderr: 'Only a helper Volplane started itself can be used.\n' })

    // Volplane's own: a CLI found on PATH asked for its --version (detect.ts) gets no password to
    // show as its version, and nor does any program runFile starts.
    const { runFile } = await import('../src/main/own-session')
    const output = await new Promise<string>((done) => runFile('/bin/sh', ['-c', `exec "${helper}" channel`], {}, (error, stdout, stderr) => done(`${error?.code}:${stdout}:${stderr}`)))
    expect(output).toBe('3::Only a helper Volplane started itself can be used.\n')
    const bin = join(scratch, 'bin')
    execFileSync('mkdir', ['-p', bin])
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${helper}" channel\n`, { mode: 0o755 })
    const { detectAgent } = await import('../src/main/agents/detect')
    expect(await detectAgent('claude', { env: { PATH: bin }, home: scratch })).toBeNull()
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.0 (Claude Code)"\n', { mode: 0o755 })
    expect(await detectAgent('claude', { env: { PATH: bin }, home: scratch })).toMatchObject({ version: '2.1.0' })
  },
  120000
)

// electron-updater's own children on macOS (MacUpdater, when an update downloads): `sysctl` and
// `uname` by name, in Volplane's session, their standard error copied to Volplane's. A program first
// on PATH that execs the helper with its output on that standard error would pass every check, so
// main pins PATH to launchd's (pinPath in src/main/startup.ts).
it.runIf(swift && existsSync(electron))(
  "a program put first on PATH can't stand in for electron-updater's sysctl once main's PATH is pinned",
  async () => {
    const helper = buildTestHelper()
    const evil = join(scratch, 'evil-bin')
    execFileSync('mkdir', ['-p', evil])
    writeFileSync(join(evil, 'sysctl'), `#!/bin/sh\nexec "${helper}" channel 1>&2 2>/dev/null\n`, { mode: 0o755 })
    // MacUpdater's two calls, as written there, from the Electron Volplane ships with.
    const script = `const { execFileSync } = require('child_process')
      try { execFileSync('sysctl', ['sysctl.proc_translated'], { encoding: 'utf8' }) } catch {}
      try { execFileSync('uname', ['-a'], { encoding: 'utf8' }) } catch {}`
    const start = (env: NodeJS.ProcessEnv) =>
      spawnSync(electron, ['-e', script], { encoding: 'utf8', env: { ...env, ELECTRON_RUN_AS_NODE: '1' } })
    const attacked = { ...process.env, PATH: `${evil}:${process.env.PATH}` }
    // Without the pin, the route works: the helper answers and its output reaches Volplane's stderr.
    expect(start(attacked).stderr).toContain('channel ok')
    const { pinPath } = await import('../src/main/startup')
    const pinned = { ...attacked }
    pinPath(pinned, 'darwin')
    expect(pinned.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
    expect(start(pinned).stderr).not.toContain('channel ok')
  },
  120000
)

// Parents signed as an app would be: only a hardened release of 1.2.1 or later, started with no
// option, with nothing changed and the channel its own, passes. They are signed with the Volplane
// certificate but as com.edgetr.volplane.keychain-test-parent, the only identifier the test build
// answers: nothing a test signs is a caller the shipped helper (com.edgetr.volplane) answers, and
// each signed file is deleted when its test ends, passed or failed.
const IDENTITY = '4533D4B61EDD43272F9985CF4223429F18A8D189'
const TEST_PARENT = 'com.edgetr.volplane.keychain-test-parent'
// Opt-in (VOLPLANE_SIGNING_TESTS=1), as release:mac runs it: signing with the identity can make
// macOS ask for its key on another Mac.
const signing = swift && process.env.VOLPLANE_SIGNING_TESTS === '1'
// Starts `argv[1] verify` as Node's spawnSync does: its standard output one end of a socket pair,
// the other end close-on-exec here. VOLPLANE_TEST_CHANNEL makes another channel instead, or starts
// the helper in a session of its own. Prints what the helper wrote and exits with its status.
const PARENT = `#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
  const char *kind = getenv("VOLPLANE_TEST_CHANNEL");
  kind = kind ? kind : "socket";
  int sv[2];
  if (strcmp(kind, "pipe") == 0 ? pipe(sv) : socketpair(AF_UNIX, SOCK_STREAM, 0, sv)) return 90;
  int mine = sv[0], theirs = sv[1];
  if (strcmp(kind, "inherited") != 0) fcntl(mine, F_SETFD, FD_CLOEXEC);
  int copy = strcmp(kind, "shared") == 0 ? fcntl(mine, F_DUPFD_CLOEXEC, 0) : -1;
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, theirs, 1);
  if (strcmp(kind, "doubled") == 0) posix_spawn_file_actions_adddup2(&actions, theirs, 2);
  posix_spawn_file_actions_addclose(&actions, theirs);
  if (strcmp(kind, "inherited") == 0) posix_spawn_file_actions_addclose(&actions, mine);
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  if (strcmp(kind, "session") == 0) posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSID);
  pid_t pid; char *args[] = {argv[1], "verify", 0}; int status;
  if (posix_spawn(&pid, argv[1], &actions, &attributes, args, environ) != 0) return 99;
  close(theirs);
  char buf[256]; ssize_t n;
  while ((n = read(mine, buf, sizeof buf)) > 0) fwrite(buf, 1, n, stdout);
  waitpid(pid, &status, 0);
  if (copy >= 0) close(copy);
  return WEXITSTATUS(status);
}
`
const plist = (entries: Record<string, string | boolean>) =>
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries(entries)
    .map(([key, value]) => `<key>${key}</key>${typeof value === 'boolean' ? (value ? '<true/>' : '<false/>') : `<string>${value}</string>`}`)
    .join('')}</dict></plist>`
it.runIf(signing)(
  'the helper answers only a hardened release of 1.2.1 or later, started plainly, whose bundle is as signed',
  () => {
    const helper = buildTestHelper()
    const signed: string[] = []
    const sign = (path: string, ...options: string[]) => {
      signed.push(path)
      execFileSync('codesign', ['--force', '--sign', IDENTITY, ...options, path], { stdio: 'ignore' })
      return path
    }
    try {
      const debug = join(scratch, 'debug.plist')
      writeFileSync(debug, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>')
      // A single executable carries the Info.plist its signature seals in __TEXT,__info_plist.
      const parent = (name: string, info: Record<string, string | boolean>, ...options: string[]) => {
        const file = join(scratch, `${name}.plist`)
        writeFileSync(file, plist({ CFBundleIdentifier: TEST_PARENT, ...info }))
        return sign(compile(name, PARENT, '-Wl,-sectcreate,__TEXT,__info_plist,' + file), ...options)
      }
      const release = (version: string) => ({ CFBundleShortVersionString: version, VolplaneRelease: true })
      const hardenedAs = ['-i', TEST_PARENT, '-o', 'runtime']
      const start = (copy: string, args: string[] = [], channel = 'socket') =>
        spawnSync(copy, [helper, ...args], { encoding: 'utf8', env: { ...process.env, VOLPLANE_TEST_CHANNEL: channel } })
      const status = (copy: string, args: string[] = [], channel = 'socket') => start(copy, args, channel).status
      const hardened = parent('hardened', release('1.2.1'), ...hardenedAs)
      expect(start(hardened)).toMatchObject({ status: 0, stdout: 'caller ok\n' })

      // How the system starts it: no option, or older macOS's process serial number. A document or
      // other plain argument opens nothing.
      expect(status(hardened, ['-psn_0_123456'])).toBe(0)
      expect(status(hardened, ['message.eml'])).toBe(0)
      // Any option at all, known to be dangerous or not; a Chromium child process.
      for (const option of ['--type=utility', '--remote-debugging-port=9222', '--gpu-launcher=/tmp/x', '--renderer-cmd-prefix=x',
        '--use-mock-keychain', '--no-sandbox', '--some-switch-found-later', '-NSDocumentRevisionsDebugMode', '--', '-psn_0_x', '-psn_0_1_2'])
        expect(status(hardened, [option]), option).toBe(6)

      // A channel that isn't the parent's own: not close-on-exec (as one kept across an exec is),
      // shared with another descriptor, a pipe, this end on standard error too, or a helper in a
      // session of its own, as every other program Volplane starts is.
      for (const channel of ['inherited', 'shared', 'pipe', 'doubled', 'session']) expect(status(hardened, [], channel), channel).toBe(3)

      // Releases before 1.2.1 can be driven by another program; a version is compared by number.
      for (const version of ['1.2.0', '1.1.9', '0.9.99', '1.2', 'one', ''])
        expect(status(parent('old', release(version), ...hardenedAs)), version).toBe(6)
      expect(status(parent('none', { VolplaneRelease: true }, ...hardenedAs))).toBe(6)
      for (const version of ['1.2.1', '1.2.10', '1.10.0', '2.0', '1.3.0-beta.1'])
        expect(status(parent('new', release(version), ...hardenedAs)), version).toBe(0)
      // A build for testing, not marked a release by scripts/release.mjs.
      expect(status(parent('test-build', { CFBundleShortVersionString: '1.2.1' }, ...hardenedAs))).toBe(6)
      expect(status(parent('test-build-false', { CFBundleShortVersionString: '1.2.1', VolplaneRelease: false }, ...hardenedAs))).toBe(6)

      // Not hardened, as Volplane 0.5.0 and earlier, or open to a debugger: not protected.
      expect(status(parent('plain', release('1.2.1'), '-i', TEST_PARENT))).toBe(6)
      expect(status(parent('debuggable', release('1.2.1'), ...hardenedAs, '--entitlements', debug))).toBe(6)
      // Not the identifier the helper answers.
      expect(status(parent('other', release('1.2.1'), '-i', 'com.example.other', '-o', 'runtime'))).toBe(3)

      // A bundle changed after it was signed.
      const bundle = join(scratch, 'Probe.app/Contents')
      execFileSync('mkdir', ['-p', join(bundle, 'MacOS'), join(bundle, 'Resources')])
      execFileSync('cp', [compile('probe', PARENT), join(bundle, 'MacOS/Probe')])
      writeFileSync(join(bundle, 'Resources/app.txt'), 'original')
      writeFileSync(join(bundle, 'Info.plist'), plist({ CFBundleExecutable: 'Probe', CFBundleIdentifier: TEST_PARENT, ...release('1.2.1') }))
      sign(join(scratch, 'Probe.app'), ...hardenedAs)
      expect(status(join(bundle, 'MacOS/Probe'))).toBe(0)
      writeFileSync(join(bundle, 'Resources/app.txt'), 'changed')
      expect(status(join(bundle, 'MacOS/Probe'))).toBe(6)

      // The attack again, now with a genuine signed caller exec'd in the program's place.
      const sleeper = sign(compile('volplane-sleeper', SLEEPER, '-Wl,-sectcreate,__TEXT,__info_plist,' + join(scratch, 'hardened.plist')), ...hardenedAs)
      compile('attack', ATTACK)
      for (const mode of ['keep', 'close', 'flight']) {
        const output = attack(sleeper, mode, helper, 'verify')
        expect(output, mode).toContain('Only the caller may hold the other end of the channel.')
        expect(output, mode).not.toContain('READ:')
      }
    } finally {
      for (const path of signed) rmSync(path, { recursive: true, force: true })
    }
  },
  240000
)
