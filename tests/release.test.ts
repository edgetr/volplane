// @vitest-environment node
import { isAbsolute } from 'node:path'
import { gzipSync } from 'node:zlib'
import { beforeEach, expect, it, vi } from 'vitest'
import packageJson from '../package.json'

const boundary = vi.hoisted(() => ({ exec: vi.fn(), write: vi.fn() }))
vi.mock('node:child_process', () => ({ execFileSync: boundary.exec, spawnSync: vi.fn() }))
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  statSync: vi.fn(() => ({ size: 12 })),
  writeFileSync: boundary.write
}))
// @ts-expect-error The release CLI is JavaScript, imported here to exercise its actual boundaries.
import * as release from '../scripts/release.mjs'
const { parseArgs, checkSource, productionGoogleClient, runPackageBin, checkWindowsFuses,
  withWindowsSource, macAssetSnapshot, checkMacAssets, replaceWindows, externalModules, checkBundle, checkBlockmap,
  parseDeveloperIdIdentities, resolveMacSigningIdentity, resolveNotaryAuth, parseNotaryResult, checkMacSignatureInfo,
  DEFAULT_NOTARY_PROFILE, repos, BRIDGE, pointsAtReleases, bridgedWindowsVersion } = release

const mac = 'd'.repeat(40), windows = 'e'.repeat(40)
const tag = `v${packageJson.version}`
const assets = [
  { name: `Volplane-${packageJson.version}-arm64-mac.zip`, id: 1, size: 12, digest: 'sha256:mac-zip' },
  { name: 'Volplane.dmg', id: 2, size: 12, digest: 'sha256:mac-dmg' },
  { name: 'latest-mac.yml', id: 3, size: 12, digest: 'sha256:mac-feed' },
  { name: 'Volplane-Setup.exe', id: 4, size: 12 },
  { name: 'Volplane-Setup.exe.blockmap', id: 5, size: 12 },
  { name: 'latest.yml', id: 6, size: 12 }
]

beforeEach(() => vi.clearAllMocks())

it('requires an explicit full Windows source, without changing the split release options', () => {
  expect(parseArgs([])).toMatchObject({ mode: 'both', windowsSource: null, skipNotarize: false })
  expect(parseArgs(['--mac', '--no-windows'])).toMatchObject({ mode: 'mac', noWindows: true })
  expect(parseArgs(['--mac', '--dry-run', '--skip-notarize'])).toMatchObject({ mode: 'mac', dry: true, skipNotarize: true })
  expect(parseArgs(['--win', '--dry-run', `--windows-source=${windows}`]))
    .toMatchObject({ mode: 'win', dry: true, windowsSource: windows })
  for (const args of [
    ['--mac', `--windows-source=${windows}`], [`--windows-source=${windows}`],
    ['--win', '--windows-source=abcdef0'], ['--win', '--windows-source='],
    ['--win', `--windows-source=${windows}`, `--windows-source=${windows}`],
    ['--win', '--no-windows'],
    ['--mac', '--skip-notarize'],
    ['--win', '--dry-run', '--skip-notarize']
  ]) expect(() => parseArgs(args)).toThrow()
})

function git({ head = windows, dirty = '', ancestor = true, origin = 'https://github.com/edgetr/volplane.git', remoteHead = null as string | null } = {}) {
  return vi.fn((_command: string, args: string[]) => {
    if (args[0] === 'status') return dirty
    if (args[0] === 'merge-base') {
      if (!ancestor) throw Object.assign(new Error('not an ancestor'), { status: 1 })
      return ''
    }
    if (args[1] === 'HEAD') return head
    if (args[1] === `${tag}^{commit}`) return mac
    if (args[1] === '--abbrev-ref') return 'main'
    if (args[0] === 'remote') return origin
    if (args[0] === 'fetch') return ''
    if (args[1] === 'origin/main') return remoteHead ?? head
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })
}

it('keeps the exact Mac tag as the default and admits only the named clean descendant HEAD', () => {
  expect(checkSource('win', null, git({ head: mac }))).toBe(mac)
  expect(() => checkSource('win', null, git())).toThrow(`check out ${tag}`)
  const command = git()
  expect(checkSource('win', windows, command)).toBe(windows)
  expect(command).toHaveBeenCalledWith('git', ['merge-base', '--is-ancestor', mac, windows])
  expect(command.mock.calls.every(([, args]) => !['tag', 'push', 'checkout'].includes(args[0]!))).toBe(true)
  expect(() => checkSource('win', mac, git())).toThrow(/exact HEAD/)
  expect(() => checkSource('win', windows, git({ dirty: ' M src/main/index.ts' }))).toThrow(/commit or stash/)
  expect(() => checkSource('win', windows, git({ ancestor: false }))).toThrow(`descend from ${tag}`)
  expect(() => checkSource('mac', windows, git())).toThrow(/with --win only/)
})

it('releases macOS only from a main that is exactly edgetr/volplane\'s main', () => {
  expect(checkSource('mac', null, git({ head: mac }))).toBe(mac)
  expect(checkSource('mac', null, git({ head: mac, origin: 'git@github.com:edgetr/volplane.git' }))).toBe(mac)
  expect(() => checkSource('mac', null, git({ head: mac, origin: 'https://github.com/edgetr/Glide.git' }))).toThrow(/origin must be/)
  expect(() => checkSource('mac', null, git({ head: mac, remoteHead: windows }))).toThrow(/match/)
})

it('reads the Windows version a feed names, for the bridge check', () => {
  expect(bridgedWindowsVersion("version: 1.3.0\nfiles:\n  - url: Volplane-Setup.exe\n")).toBe('1.3.0')
  expect(bridgedWindowsVersion("version: '1.2.6'\n")).toBe('1.2.6')
  expect(bridgedWindowsVersion('files: []\n')).toBeNull()
})

it('checks an explicitly named source even during a dry run, before any build or publication', () => {
  boundary.exec.mockReturnValue(Buffer.from(' M src/main/index.ts'))
  expect(() => release.main(['--win', '--dry-run', `--windows-source=${windows}`])).toThrow(/commit or stash/)
  expect(boundary.exec.mock.calls.map(([command, args]) => [command, args]))
    .toEqual([['git', ['status', '--porcelain']]])
})

it('accepts only the production Desktop Google project, without echoing client contents on failure', () => {
  const installed = { project_id: 'volplane', client_id: 'production.apps.googleusercontent.com', client_secret: 'private-test-value' }
  expect(productionGoogleClient(JSON.stringify({ installed }))).toBe(installed.client_id)
  for (const text of ['bad JSON', JSON.stringify({ web: installed }),
    JSON.stringify({ installed: { ...installed, project_id: 'volplane-mail' } }),
    JSON.stringify({ installed: { ...installed, client_secret: '' } })]) {
    expect(() => productionGoogleClient(text)).toThrow(/production volplane/)
    expect(() => productionGoogleClient(text)).not.toThrow(/private-test-value/)
  }
})

it('runs installed JavaScript with Node and literal argument arrays instead of Windows command shims', () => {
  boundary.exec.mockReturnValue(Buffer.from('built'))
  const args = ['--prepackaged', 'C:\\Release Build\\Volplane & tools', '--publish', 'never']
  expect(runPackageBin('electron-builder', 'electron-builder', args)).toBe('built')
  const [executable, passed, options] = boundary.exec.mock.calls[0]!
  expect(executable).toBe(process.execPath)
  expect(isAbsolute(passed[0])).toBe(true)
  expect(passed[0]).toMatch(/electron-builder[/\\]cli\.js$/)
  expect(passed.slice(1)).toEqual(args)
  expect(options).toMatchObject({ windowsHide: true })
  expect(options.shell).toBeUndefined()
  expect(options.env).not.toHaveProperty('VOLPLANE_UPDATE_KEY')
  expect(options.env).not.toHaveProperty('VOLPLANE_UPDATE_PUBLIC_KEY')
})

it('refuses a missing or incorrectly hardened Windows fuse', () => {
  const fuses = 'RunAsNode is Disabled\nEnableNodeOptionsEnvironmentVariable is Disabled\n' +
    'EnableNodeCliInspectArguments is Disabled\nEnableEmbeddedAsarIntegrityValidation is Enabled\n' +
    'OnlyLoadAppFromAsar is Enabled\nEnableCookieEncryption is Disabled\n'
  expect(() => checkWindowsFuses(fuses)).not.toThrow()
  expect(() => checkWindowsFuses(fuses.replace('RunAsNode is Disabled', 'RunAsNode is Enabled'))).toThrow(/RunAsNode/)
  expect(() => checkWindowsFuses(fuses.replace('OnlyLoadAppFromAsar is Enabled', ''))).toThrow(/OnlyLoadAppFromAsar/)
})

it('records Windows provenance once and retains the Mac release text', () => {
  const body = '# Volplane 1.0.0\n\nMac release text.\n\nWindows stays on 0.7.1 until its build is checked on Windows.\n'
  const notes = withWindowsSource(body, windows)
  expect(notes).toBe(`# Volplane 1.0.0\n\nMac release text.\n\nWindows source: ${windows}.\n`)
  expect(withWindowsSource(notes, windows)).toBe(notes)
  expect(withWindowsSource(notes, mac)).not.toContain(windows)
})

it('allows Windows assets to change but detects replacement or loss of a Mac asset, even at the same size', () => {
  const preserved = macAssetSnapshot(assets)
  expect(() => checkMacAssets(preserved, assets.map((asset) =>
    asset.name === 'Volplane-Setup.exe' ? { ...asset, id: 77 } : asset).reverse())).not.toThrow()
  expect(() => checkMacAssets(preserved, assets.map((asset) =>
    asset.name === 'Volplane.dmg' ? { ...asset, id: 99 } : asset))).toThrow(/Mac assets changed/)
  expect(() => checkMacAssets(preserved, assets.filter((asset) => asset.name !== 'latest-mac.yml'))).toThrow(/missing/)
})

it('uploads only the Windows installer and blockmap, then the feed, and verifies the Mac assets afterwards', () => {
  boundary.exec.mockImplementation((_command: string, args: string[]) => {
    if (args[0] === 'api') return Buffer.from(JSON.stringify({ assets }))
    if (args.includes('body')) return Buffer.from('# Mac release notes\n')
    if (args.includes('assets')) return Buffer.from(JSON.stringify({ assets }))
    return Buffer.from('')
  })
  replaceWindows(windows)
  const uploads = boundary.exec.mock.calls.map(([, args]) => args as string[]).filter((args) => args[1] === 'upload')
  expect(uploads).toEqual(repos().flatMap((repo: string) => [
    ['release', 'upload', tag, 'release/Volplane-Setup.exe', 'release/Volplane-Setup.exe.blockmap', '--repo', repo, '--clobber'],
    ['release', 'upload', tag, 'release/latest.yml', '--repo', repo, '--clobber']
  ]))
  expect(boundary.write).toHaveBeenCalledWith('release/release-notes.md', expect.stringContaining(`Windows source: ${windows}.`))
  expect(boundary.exec.mock.calls.at(-1)?.[1]).toEqual(['api', `repos/${repos().at(-1)}/releases/tags/${tag}`])
})

it('publishes the bridge release where older installs look as well, and later ones to edgetr/volplane alone', () => {
  expect(repos(BRIDGE)).toEqual(['edgetr/volplane', 'edgetr/volplane-releases'])
  expect(repos('1.3.1')).toEqual(['edgetr/volplane'])
})

it('accepts only an update feed that names edgetr/volplane itself', () => {
  expect(pointsAtReleases('owner: edgetr\nrepo: volplane\nprovider: github\n')).toBe(true)
  expect(pointsAtReleases('owner: edgetr\nrepo: volplane-releases\nprovider: github\n')).toBe(false)
  expect(pointsAtReleases('owner: someone\nrepo: volplane\nprovider: github\n')).toBe(false)
})

it('finds the packages main loads at run time, not names inside strings or Node built-ins', () => {
  expect(externalModules(`const a = require("electron"), b = require("node:fs"), c = require("path")
    const d = require("zod"), e = require("nodemailer/lib/mime-funcs"), f = await import("electron-updater")
    const g = require("./local"), script = \`ObjC.import('AppKit')\`, h = require("@scope/pkg/sub")
    /**
     * @param { import('a-type-only-package').Picker } picker
     */
    // require("commented-out")`))
    .toEqual(['@scope/pkg/sub', 'electron-updater', 'nodemailer/lib/mime-funcs', 'zod'])
})

it('accepts an app bundle that holds the build, main\'s packages and this platform\'s SQLite binary alone', () => {
  const sqlite = (name: string) => `/node_modules/better-sqlite3/prebuilds/${name}`
  const bundle = ['/out', '/out/main', '/out/main/index.js', '/out/preload/index.cjs', '/out/renderer/index.html', '/package.json', '/node_modules/zod/package.json', '/node_modules/@scope/pkg/package.json',
    '/node_modules/better-sqlite3/package.json', sqlite('darwin-arm64.node')]
  expect(() => checkBundle(bundle, ['zod', '@scope/pkg/sub', 'better-sqlite3'], 'darwin-arm64.node')).not.toThrow()
  expect(() => checkBundle([...bundle, '/src/main/index.ts'], ['zod'], 'darwin-arm64.node')).toThrow(/should not/)
  // A check bundle left at out/'s top level (the native checks build into out-tests/).
  expect(() => checkBundle([...bundle, '/out/ai-native-check.cjs'], ['zod'], 'darwin-arm64.node')).toThrow(/should not/)
  expect(() => checkBundle([...bundle, '\\out\\fake-gmail-abc.js'], ['zod'], 'darwin-arm64.node')).toThrow(/should not/)
  expect(() => checkBundle([...bundle, '/out/mainly.js'], ['zod'], 'darwin-arm64.node')).toThrow(/should not/)
  expect(() => checkBundle([...bundle, sqlite('linux-x64.node')], ['zod'], 'darwin-arm64.node')).toThrow(/other than/)
  expect(() => checkBundle(bundle, ['nodemailer'], 'darwin-arm64.node')).toThrow(/lacks nodemailer/)
  expect(() => checkBundle(bundle, [], 'darwin-arm64.node')).toThrow(/lost its way/)
})

it('accepts a block map only when its blocks add up to the file', () => {
  const map = (sizes: number[], version = '2') => gzipSync(JSON.stringify({ version, files: [{ name: 'file', offset: 0, checksums: [], sizes }] }))
  expect(() => checkBlockmap(map([10, 20]), 30)).not.toThrow()
  expect(() => checkBlockmap(map([10, 20]), 31)).toThrow(/does not describe/)
  expect(() => checkBlockmap(map([10, 20], '1'), 30)).toThrow(/does not describe/)
  expect(() => checkBlockmap(Buffer.from('not gzip'), 30)).toThrow(/not readable/)
})

it('discovers only valid Developer ID Application identities and enforces optional overrides', () => {
  const onlyDev = `  1) ${'1'.repeat(40)} "Apple Development: someone@example.com (DEV0000001)"\n  2) ${'2'.repeat(40)} "Volplane"\n     2 valid identities found`
  expect(parseDeveloperIdIdentities(onlyDev)).toEqual([])
  expect(() => resolveMacSigningIdentity(onlyDev, {})).toThrow(/Developer ID Application/)

  const hashA = 'A'.repeat(40), hashB = 'B'.repeat(40)
  const single = `${onlyDev}\n  3) ${hashA} "Developer ID Application: Example Corp (TEAM123456)"\n`
  expect(resolveMacSigningIdentity(single, {})).toEqual({
    hash: hashA,
    name: 'Developer ID Application: Example Corp (TEAM123456)',
    teamId: 'TEAM123456'
  })
  expect(resolveMacSigningIdentity(single, { VOLPLANE_APPLE_TEAM_ID: 'TEAM123456' }).teamId).toBe('TEAM123456')
  expect(() => resolveMacSigningIdentity(single, { VOLPLANE_APPLE_TEAM_ID: 'OTHER99999' })).toThrow(/TEAM123456/)

  const multiple = `${single}  4) ${hashB} "Developer ID Application: Second Corp (TEAM999999)"\n`
  expect(() => resolveMacSigningIdentity(multiple, {})).toThrow(/multiple/)
  expect(resolveMacSigningIdentity(multiple, { VOLPLANE_SIGN_IDENTITY: hashB }).teamId).toBe('TEAM999999')
  expect(() => resolveMacSigningIdentity(multiple, { VOLPLANE_SIGN_IDENTITY: 'missing' })).toThrow(/did not match/)
})

it('resolves notarytool credentials and parses submission JSON', () => {
  expect(resolveNotaryAuth({}, () => '/tmp/key.p8')).toEqual({
    kind: 'profile',
    profile: DEFAULT_NOTARY_PROFILE,
    label: `notarytool profile "${DEFAULT_NOTARY_PROFILE}"`,
    args: ['--keychain-profile', DEFAULT_NOTARY_PROFILE]
  })
  expect(resolveNotaryAuth({ VOLPLANE_NOTARY_PROFILE: 'custom-profile' }, () => '/tmp/key.p8')).toMatchObject({
    kind: 'profile',
    profile: 'custom-profile',
    args: ['--keychain-profile', 'custom-profile']
  })
  expect(
    resolveNotaryAuth(
      { APPLE_API_KEY: '/outside/AuthKey.p8', APPLE_API_KEY_ID: 'KEY123', APPLE_API_ISSUER: 'ISSUER-UUID' },
      () => '/outside/AuthKey.p8'
    )
  ).toMatchObject({
    kind: 'api-key',
    args: ['--key', '/outside/AuthKey.p8', '--key-id', 'KEY123', '--issuer', 'ISSUER-UUID']
  })
  expect(() => resolveNotaryAuth({ APPLE_API_KEY: '/outside/AuthKey.p8' }, () => '/outside/AuthKey.p8')).toThrow(/together/)
  expect(parseNotaryResult('{"id":"abc-123","status":"Accepted","message":"Processing complete"}')).toEqual({
    id: 'abc-123',
    status: 'Accepted'
  })
  expect(() => parseNotaryResult('not json')).toThrow(/unreadable/)
})

it('checks Developer ID authority, TeamIdentifier, timestamp, hardened runtime and exact entitlements', () => {
  const plist = '<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>'
  const okStderr = [
    'CodeDirectory v=20500 size=1000 flags=0x10000(runtime) hashes=1+2',
    'Authority=Developer ID Application: Example Corp (TEAM123456)',
    'TeamIdentifier=TEAM123456',
    'Timestamp=10 Dec 2026 at 10:00:00'
  ].join('\n')
  expect(() => checkMacSignatureInfo(okStderr, plist, plist, 'TEAM123456')).not.toThrow()
  expect(() => checkMacSignatureInfo(okStderr.replace('Developer ID Application:', 'Apple Development:'), plist, plist, 'TEAM123456')).toThrow(/Developer ID Application/)
  expect(() => checkMacSignatureInfo(okStderr.replace('TeamIdentifier=TEAM123456', 'TeamIdentifier=WRONG00000'), plist, plist, 'TEAM123456')).toThrow(/TeamIdentifier/)
  expect(() => checkMacSignatureInfo(okStderr.replace('Timestamp=10 Dec 2026 at 10:00:00', ''), plist, plist, 'TEAM123456')).toThrow(/timestamp/)
  expect(() => checkMacSignatureInfo(okStderr.replace('flags=0x10000(runtime)', 'flags=0x0(none)'), plist, plist, 'TEAM123456')).toThrow(/hardened runtime/)
  const extraEntitlement = '<plist><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>'
  expect(() => checkMacSignatureInfo(okStderr, extraEntitlement, plist, 'TEAM123456')).toThrow(/other entitlements/)
})
