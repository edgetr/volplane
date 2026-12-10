// Publishes the version in package.json as a Volplane release for the in-app updater. macOS and
// Windows can ship together or one after the other (owner decision 2026-10-30):
//
//   npm run release:mac   macOS only. The new release also holds the previous latest release's
//                         Windows files, copied unchanged, so the site's Windows download and the
//                         Windows updater (both read the latest release) stay on the last Windows
//                         version that was checked on Windows, and its notes say so.
//                         --no-windows publishes without Windows files, for when there are none.
//   npm run release:win   later, once that version passes on a Windows machine: builds its Windows
//                         installer and replaces the carried Windows files in that version's
//                         existing release, never touching the Mac files, and drops the note.
//   npm run release       both at once.
//
// VOLPLANE_GOOGLE_CLIENT=/abs/path/outside/repo/client.json VOLPLANE_UPDATE_KEY=/abs/path/outside/repo/key.pem \
//   node scripts/release.mjs [--mac | --win | --both] [--no-windows] [--dry-run] [--skip-notarize]
//                           [--windows-source=<full commit SHA>]
// Windows normally uses the Mac source tag. A reviewed Windows fix may name its exact descendant
// commit explicitly; the Windows feed and release notes record it without moving the Mac tag.
// (VOLPLANE_UPDATE_KEY is only needed where a Windows installer is built.) --dry-run builds and
// checks, then stops before anything is published and leaves the files in release/.
// --skip-notarize is allowed only with --dry-run (never for a published release).
//
// Mac signing & notarization: auto-discovers the valid "Developer ID Application" certificate in
// the login Keychain (override with VOLPLANE_SIGN_IDENTITY; optionally pin VOLPLANE_APPLE_TEAM_ID).
// Notarizes with `xcrun notarytool` using the Keychain profile in VOLPLANE_NOTARY_PROFILE (default
// "volplane-notary", created once via `xcrun notarytool store-credentials`), or App Store Connect
// API key env vars (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER).
//
// Builds the packaged app as a release build (VOLPLANE_RELEASE=1), which embeds the production
// Google Desktop client from VOLPLANE_GOOGLE_CLIENT and offers no client import. The Mac app is
// hardened and signed inside-out with the Developer ID Application certificate (Hardened Runtime,
// secure timestamps, Library Validation enabled), notarized with Apple and stapled, zipped (for
// electron-updater / Squirrel.Mac), packed into Volplane.dmg which is also signed, notarized and
// stapled, and described by latest-mac.yml for electron-updater. The zip's block map
// (Volplane-<version>-arm64-mac.zip.blockmap) goes with it: electron-updater compares it with the
// installed version's (read from that version's release, or kept from the last update) and
// downloads only the blocks that changed. Before anything is signed the built app is checked to
// hold only the build, the packages main loads and this platform's SQLite binary, and to load them. The release is created in
// edgetr/volplane, the public source repository, with the notes in docs/releases/<version>.md, which
// then keeps only the newest three releases. Releases up to 1.2.6 went to edgetr/volplane-releases,
// and those installs only check there: the bridge release (BRIDGE) is published to both, so they
// update into a build whose feed is edgetr/volplane. Later releases go to edgetr/volplane alone, and
// the old repository keeps the bridge as its latest release for good.
//
// Windows is built here too, from the same bundle: a per-user NSIS installer (Volplane-Setup.exe,
// also what the site links to) that electron-updater downloads and runs from inside the app, its
// blockmap for smaller updates, and latest.yml. better-sqlite3 loads its prebuilt Node-API binary
// for win32-x64, so nothing native is compiled for it. The installer is not code-signed yet:
// instead latest.yml carries Volplane's own Ed25519 signature over its version and hash, made with
// the key in VOLPLANE_UPDATE_KEY, and the app installs only an update that verifies
// (src/main/update-signature.ts).
//
// Why files are copied rather than linked: electron-updater reads latest.yml from the latest
// release and downloads every file the feed names from that same release (releases/download/<tag>/),
// and the site links to releases/latest/download/. A release therefore holds everything it serves.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { gunzipSync } from 'node:zlib'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = 'edgetr/volplane'
const LEGACY = 'edgetr/volplane-releases'
export const BRIDGE = '1.3.0'
// Every repository this version is published to: the bridge also goes where older installs look.
export const repos = (v = version) => (v === BRIDGE ? [REPO, LEGACY] : [REPO])
export const DEFAULT_NOTARY_PROFILE = 'volplane-notary'
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const tag = `v${version}`
const app = 'release/mac-arm64/Volplane.app'
const zip = `release/Volplane-${version}-arm64-mac.zip`
// The zip's block map: electron-updater reads it (and the previous version's, from that release) to
// download only the blocks of the zip that changed, as it does for the Windows installer.
const zipMap = `${zip}.blockmap`
// One name in every release, so volplane.me can link to releases/latest/download/Volplane.dmg.
const dmg = 'release/Volplane.dmg'
const feed = 'release/latest-mac.yml'
const notes = `docs/releases/${version}.md`
const setup = 'release/Volplane-Setup.exe'
const setupMap = `${setup}.blockmap`
const winFeed = 'release/latest.yml'
const winApp = 'release/win-unpacked'
// The Windows files of a release, by the names the site, the updater and latest.yml know them.
const WINDOWS = [basename(setup), basename(setupMap), basename(winFeed)]
// Where the previous release's Windows files are held until they go into the new one.
const carryDir = 'release/windows-carried'
const releaseNotes = 'release/release-notes.md'
const env = { ...process.env, VOLPLANE_RELEASE: '1' }
delete env.ELECTRON_RUN_AS_NODE
// Builds never see the signing key, and a release never carries a test key.
delete env.VOLPLANE_UPDATE_KEY
delete env.VOLPLANE_UPDATE_PUBLIC_KEY
// package:mac builds the bundle (out/) that the Windows build packs too.
let bundleBuilt = false

// Output is returned when piped; a command whose output goes to the terminal returns ''.
const run = (command, args, options = {}) =>
  (execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], env, windowsHide: true, ...options }) ?? '')
    .toString()
    .trim()
class ReleaseError extends Error {}
const fail = (message) => {
  throw new ReleaseError(message)
}
const sha512Of = (file) => createHash('sha512').update(readFileSync(file)).digest('base64')
const megabytes = (file) => `${Math.round(statSync(file).size / 1048576)} MB`

// npm/npx are .cmd shims on Windows. Run installed JavaScript entrypoints with Node, with no
// shell or package download; paths and arguments (including spaces) remain separate arguments.
const require = createRequire(import.meta.url)
export function runPackageBin(packageName, binName, args, options = {}) {
  const manifest = require.resolve(`${packageName}/package.json`)
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'))
  const entry = typeof bin === 'string' ? bin : bin?.[binName]
  if (typeof entry !== 'string') fail(`${packageName} has no installed ${binName} entrypoint.`)
  return run(process.execPath, [resolve(dirname(manifest), entry), ...args], options)
}

// ---- What the app bundle holds -------------------------------------------------------------------

// The packages out/main/index.js loads at run time (electron-vite bundles everything else into
// out/), as the names its require() and import() calls give. Comment lines don't count: bundled
// libraries keep their JSDoc, whose types say import('a-package').
export function externalModules(source) {
  const names = new Set()
  const code = source.split('\n').filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line)).join('\n')
  for (const match of code.matchAll(/(?<![.\w$])(?:require|import)\(\s*["']([^"'./][^"']*)["']\s*\)/g)) {
    const specifier = match[1]
    if (specifier === 'electron' || specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0])) continue
    names.add(specifier)
  }
  return [...names].sort()
}
const packageName = (specifier) => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')

// The app.asar entries must be the built bundle and the packages main loads, with this platform's
// SQLite binary alone: a files pattern that stops matching (platform `files` replace the shared
// ones) would otherwise put the repository or every platform's binary into the app.
export function checkBundle(entries, modules, binary) {
  const listed = entries.map((entry) => entry.replaceAll('\\', '/').replace(/^\//, ''))
  const stray = listed.filter((entry) => !/^(?:out\/(?:main|preload|renderer)(?:\/|$)|out$|node_modules(?:\/|$)|package\.json$)/.test(entry))
  if (stray.length) fail(`the app bundle holds files it should not: ${stray.slice(0, 5).join(', ')}.`)
  if (!modules.length) fail('main loads no packages; the check lost its way.')
  for (const specifier of modules)
    if (!listed.includes(`node_modules/${packageName(specifier)}/package.json`))
      fail(`the app bundle lacks ${packageName(specifier)}, which main loads.`)
  const prebuilds = listed.filter((entry) => entry.startsWith('node_modules/better-sqlite3/prebuilds/'))
  if (prebuilds.join() !== `node_modules/better-sqlite3/prebuilds/${binary}`)
    fail(`the app bundle holds SQLite binaries other than ${binary}: ${prebuilds.join(', ') || 'none'}.`)
}
// Every chunk of main counts: electron-updater is bundled into one of its own, loaded at the first
// update check.
export function checkAsar(archive, binary) {
  const asar = require('@electron/asar')
  const entries = asar.listPackage(archive, { isPack: false })
  const chunks = entries
    .map((entry) => entry.replaceAll('\\', '/').replace(/^\//, ''))
    .filter((entry) => /^out\/main\/[^/]+\.c?js$/.test(entry))
  const modules = [...new Set(chunks.flatMap((chunk) => externalModules(asar.extractFile(archive, chunk).toString())))].sort()
  checkBundle(entries, modules, binary)
  return modules
}
// Runs where the app runs: every package main loads must load from the built app.asar, with the
// SQLite binary opening a database. Before hardening, while the executable still runs as Node.
export function checkLoads(executable, archive, modules) {
  const code = `const { createRequire } = require('node:module')
    const load = createRequire(process.argv[1] + '/out/main/index.js')
    for (const name of JSON.parse(process.argv[2])) load(name)
    const db = new (load('better-sqlite3'))(':memory:')
    if (db.prepare('select 1 as one').get().one !== 1) throw new Error('SQLite')`
  const result = spawnSync(executable, ['-e', code, archive, JSON.stringify(modules)], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8'
  })
  if (result.status !== 0) fail(`the built app cannot load its packages: ${(result.stderr || result.error?.message || '').trim().split('\n')[0]}`)
}

// A block map as electron-builder writes one (gzipped JSON): its blocks add up to the file.
export function checkBlockmap(compressed, size) {
  let map
  try {
    map = JSON.parse(gunzipSync(compressed).toString())
  } catch {
    fail('the block map is not readable.')
  }
  const blocks = map?.files?.[0]?.sizes
  if (map?.version !== '2' || map.files.length !== 1 || !Array.isArray(blocks) || blocks.length === 0 ||
      blocks.reduce((sum, block) => sum + block, 0) !== size)
    fail('the block map does not describe the file.')
}
// Written in a child process so the build stays synchronous; the module is the one electron-builder
// itself makes the installer's block map with.
export function writeBlockmap(file, out) {
  run(process.execPath, ['-e',
    `require('app-builder-lib/out/targets/blockmap/blockmap').buildBlockMap(process.argv[1], 'gzip', process.argv[2])
       .catch((error) => { console.error(error); process.exit(1) })`, file, out])
  checkBlockmap(readFileSync(out), statSync(file).size)
}

// ---- macOS Developer ID signing & Apple notarization ---------------------------------------------

// Parses valid "Developer ID Application" identities from `security find-identity -v -p codesigning`.
export function parseDeveloperIdIdentities(output) {
  const identities = []
  for (const line of output.split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(Developer ID Application:[^"]+\(([A-Z0-9]{10})\))"/.exec(line)
    if (match) identities.push({ hash: match[1].toUpperCase(), name: match[2], teamId: match[3] })
  }
  return identities
}

export function resolveMacSigningIdentity(output, envVars = process.env) {
  const identities = parseDeveloperIdIdentities(output)
  const wanted = envVars.VOLPLANE_SIGN_IDENTITY?.trim()
  let chosen
  if (wanted) {
    const lower = wanted.toLowerCase()
    const matches = identities.filter(
      (id) => id.hash.toLowerCase() === lower || id.name.toLowerCase() === lower || id.name.toLowerCase().includes(lower)
    )
    if (matches.length === 0)
      fail(
        `VOLPLANE_SIGN_IDENTITY (${wanted}) did not match a valid "Developer ID Application" certificate in the Keychain.`
      )
    if (matches.length > 1)
      fail(`VOLPLANE_SIGN_IDENTITY (${wanted}) matched multiple Developer ID Application certificates; pass its SHA-1 hash.`)
    chosen = matches[0]
  } else {
    if (identities.length === 0)
      fail(
        'no valid "Developer ID Application" certificate found in the Keychain. Create and install one via Xcode (Settings -> Accounts -> Manage Certificates) or developer.apple.com, or set VOLPLANE_SIGN_IDENTITY.'
      )
    if (identities.length > 1)
      fail(
        `multiple "Developer ID Application" certificates found (${identities.map((id) => id.name).join(', ')}); set VOLPLANE_SIGN_IDENTITY to choose one.`
      )
    chosen = identities[0]
  }
  const expectedTeam = envVars.VOLPLANE_APPLE_TEAM_ID?.trim()
  if (expectedTeam && chosen.teamId !== expectedTeam)
    fail(`the selected Developer ID certificate belongs to team ${chosen.teamId}, not VOLPLANE_APPLE_TEAM_ID (${expectedTeam}).`)
  return chosen
}

export function resolveNotaryAuth(envVars = process.env, checkSecret = secretFile) {
  if (envVars.APPLE_API_KEY || envVars.APPLE_API_KEY_ID || envVars.APPLE_API_ISSUER) {
    const keyFile = checkSecret('APPLE_API_KEY', 'the App Store Connect API private key (.p8)')
    const keyId = envVars.APPLE_API_KEY_ID?.trim()
    const issuer = envVars.APPLE_API_ISSUER?.trim()
    if (!keyId || !issuer) fail('set APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER together.')
    return { kind: 'api-key', label: `App Store Connect API key ${keyId}`, args: ['--key', keyFile, '--key-id', keyId, '--issuer', issuer] }
  }
  const profile = envVars.VOLPLANE_NOTARY_PROFILE?.trim() || DEFAULT_NOTARY_PROFILE
  return { kind: 'profile', profile, label: `notarytool profile "${profile}"`, args: ['--keychain-profile', profile] }
}

export function parseNotaryResult(stdout) {
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) fail('xcrun notarytool returned unreadable output.')
  let parsed
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1))
  } catch {
    fail('xcrun notarytool returned invalid JSON.')
  }
  return { id: typeof parsed?.id === 'string' ? parsed.id : null, status: typeof parsed?.status === 'string' ? parsed.status : null }
}

export function checkMacSignatureInfo(stderr, entitlementsXml, expectedEntitlementsXml, teamId) {
  if (!/^Authority=Developer ID Application:/m.test(stderr))
    fail('the app is not signed with a Developer ID Application certificate.')
  if (!new RegExp(`^TeamIdentifier=${teamId}$`, 'm').test(stderr))
    fail(`the app signature does not match TeamIdentifier=${teamId}.`)
  if (!/^Timestamp=/m.test(stderr))
    fail('the app signature does not include a secure Apple timestamp.')
  if (!/^CodeDirectory .*flags=0x10000\(runtime\)/m.test(stderr))
    fail('the app is not signed with the hardened runtime.')
  // Exactly the entitlements in build/entitlements/volplane.plist, so none that disables library
  // validation or lets another program in (a debugger, DYLD variables) arrives unnoticed.
  const entitlements = (plist) =>
    [...plist.matchAll(/<key>([^<]+)<\/key>\s*<([a-z]+)/g)].map((m) => `${m[1]}=${m[2]}`).sort().join()
  if (entitlements(entitlementsXml) !== entitlements(expectedEntitlementsXml))
    fail('the app is signed with other entitlements than build/entitlements/volplane.plist.')
}

function checkNotaryCredentials(auth) {
  const result = spawnSync('xcrun', ['notarytool', 'history', ...auth.args], { env, encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n')[0] || 'notarytool check failed'
    const hint =
      auth.kind === 'profile'
        ? ` Create it once with: xcrun notarytool store-credentials "${auth.profile}" --apple-id <your-apple-id> --team-id <TEAM_ID> --password <app-specific-password>`
        : ''
    fail(`${auth.label} is not ready (${detail}).${hint}`)
  }
}

function notarizeArtifact(file, auth) {
  console.log(`release: submitting ${basename(file)} to Apple notarization (${auth.label})…`)
  const result = spawnSync('xcrun', ['notarytool', 'submit', file, ...auth.args, '--wait', '--output-format', 'json'], {
    env,
    encoding: 'utf8'
  })
  const parsed = result.stdout ? parseNotaryResult(result.stdout) : { id: null, status: null }
  if (result.status !== 0 || parsed.status !== 'Accepted') {
    if (parsed.id) {
      const log = spawnSync('xcrun', ['notarytool', 'log', parsed.id, ...auth.args], { env, encoding: 'utf8' })
      if (log.stdout) console.error(log.stdout.trim())
    }
    const detail = (result.stderr || '').trim().split('\n')[0]
    fail(`Apple notarization of ${basename(file)} failed (status: ${parsed.status ?? 'unknown'}${detail ? `; ${detail}` : ''}).`)
  }
  console.log(`release: Apple notarized ${basename(file)} (submission ${parsed.id}).`)
}

// ---- Options -------------------------------------------------------------------------------------

const MODES = { '--mac': 'mac', '--win': 'win', '--both': 'both' }
const FLAGS = ['--dry-run', '--no-windows', '--skip-notarize']

// mac: macOS only, Windows files carried. win: Windows installer into the existing release.
// both: one new release with both (the default).
export function parseArgs(argv) {
  const unknown = argv.find((arg) => !Object.hasOwn(MODES, arg) && !FLAGS.includes(arg) && !arg.startsWith('--windows-source='))
  if (unknown)
    fail(`unknown option ${unknown} (use --mac, --win, --both, --no-windows, --dry-run, --skip-notarize, --windows-source=<SHA>).`)
  const modes = [...new Set(argv.filter((arg) => Object.hasOwn(MODES, arg)))]
  if (modes.length > 1) fail(`choose one of ${Object.keys(MODES).join(', ')}.`)
  const mode = MODES[modes[0]] ?? 'both'
  const dry = argv.includes('--dry-run')
  const noWindows = argv.includes('--no-windows')
  if (noWindows && mode !== 'mac') fail('--no-windows goes with --mac only.')
  const skipNotarize = argv.includes('--skip-notarize')
  if (skipNotarize && !dry) fail('--skip-notarize goes with --dry-run only; published Mac releases must be notarized.')
  if (skipNotarize && mode === 'win') fail('--skip-notarize goes with --mac or --both only.')
  const sources = argv.filter((arg) => arg.startsWith('--windows-source='))
  if (sources.length > 1) fail('name --windows-source only once.')
  const windowsSource = sources[0]?.slice('--windows-source='.length).toLowerCase() ?? null
  if (windowsSource !== null && (mode !== 'win' || !/^[0-9a-f]{40}$/.test(windowsSource)))
    fail('--windows-source=<full 40-character commit SHA> goes with --win only.')
  return { mode, dry, noWindows, skipNotarize, windowsSource }
}

// ---- Release notes -------------------------------------------------------------------------------

const windowsNote = (windowsVersion) =>
  `Windows stays on ${windowsVersion} until its build is checked on Windows.`
const NOTE = /(?:\r?\n)*^Windows stays on \S+ until its build is checked on Windows\.[ \t]*\r?$/m
export const withWindowsNote = (text, windowsVersion) => `${text.trimEnd()}\n\n${windowsNote(windowsVersion)}\n`
export const withoutWindowsNote = (text) => `${text.replace(NOTE, '').trimEnd()}\n`
const SOURCE_NOTE = /(?:\r?\n)*^Windows source: [0-9a-f]{40}\.[ \t]*\r?$/m
export const withWindowsSource = (text, source) =>
  `${withoutWindowsNote(text).replace(SOURCE_NOTE, '').trimEnd()}\n\nWindows source: ${source}.\n`

// ---- Checks before anything is built -------------------------------------------------------------

const released = (name, repo = REPO) => {
  try {
    run('gh', ['release', 'view', name, '--repo', repo])
    return true
  } catch (error) {
    if (error.status === undefined) throw error
    return false
  }
}

// A Windows-specific source must be an explicitly named, clean descendant of the immutable Mac
// source. Without that option, the original exact-tag guard still applies.
export function checkSource(mode, windowsSource = null, command = run) {
  if (command('git', ['status', '--porcelain'])) fail('commit or stash changes first.')
  const head = command('git', ['rev-parse', 'HEAD'])
  if (mode === 'win') {
    let tagged
    try {
      tagged = command('git', ['rev-parse', `${tag}^{commit}`])
    } catch (error) {
      if (error.status === undefined) throw error
      fail(`${tag} is not a tag here; fetch it and check it out to build its Windows installer.`)
    }
    if (windowsSource !== null) {
      if (!/^[0-9a-f]{40}$/.test(windowsSource) || head !== windowsSource)
        fail('--windows-source must name the exact HEAD being built.')
      try {
        command('git', ['merge-base', '--is-ancestor', tagged, head])
      } catch (error) {
        if (error.status === undefined) throw error
        fail(`the Windows source must descend from ${tag}; its Mac source tag stays unchanged.`)
      }
    } else if (head !== tagged) fail(`check out ${tag}, or name the reviewed Windows HEAD with --windows-source=<SHA>.`)
  } else {
    if (windowsSource !== null) fail('--windows-source goes with --win only.')
    if (command('git', ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') fail('release from main.')
    // The source tag is pushed to origin and the release is made from it, so the public source
    // and the binaries are the same commit.
    if (!/[:/]edgetr\/volplane(?:\.git)?$/.test(command('git', ['remote', 'get-url', 'origin'])))
      fail(`origin must be ${REPO}, where the source tag goes.`)
    command('git', ['fetch', 'origin', 'main'])
    if (command('git', ['rev-parse', 'origin/main']) !== head) fail(`main must match ${REPO}'s main exactly; push or pull first.`)
  }
  return head
}

// The release GitHub serves as latest, which the site's links and both updaters read; '' if none.
const latestTag = (repo = REPO) => {
  try {
    return run('gh', ['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'])
  } catch (error) {
    if (error.status === undefined) throw error
    return ''
  }
}

// A path in an environment variable that must exist and lie outside the repository.
function secretFile(variable, what) {
  const file = process.env[variable] && resolve(process.env[variable])
  if (!file || !existsSync(file)) fail(`set ${variable} to ${what}.`)
  const inside = relative(process.cwd(), file)
  if (!inside.startsWith('..') && !isAbsolute(inside)) fail(`${variable} must point outside the repository.`)
  return file
}

// Every release signs users in with the production Google client, kept outside the repository.
export function productionGoogleClient(text) {
  let client
  try { client = JSON.parse(text).installed } catch {}
  if (client?.project_id !== 'volplane' || typeof client.client_id !== 'string' ||
      !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client.client_id) ||
      typeof client.client_secret !== 'string' || !client.client_secret)
    fail('VOLPLANE_GOOGLE_CLIENT must be the production volplane Google Desktop client JSON.')
  return client.client_id
}
function readGoogleClient() {
  const file = secretFile('VOLPLANE_GOOGLE_CLIENT', 'the production Google Desktop client JSON')
  const clientId = productionGoogleClient(readFileSync(file, 'utf8'))
  env.VOLPLANE_GOOGLE_CLIENT = file
  return clientId
}

// Windows updates are signed with the key whose public half every Windows build carries.
function readUpdateKey() {
  const file = secretFile('VOLPLANE_UPDATE_KEY', 'the Ed25519 update signing key (PEM)')
  let key
  try {
    key = createPrivateKey(readFileSync(file))
  } catch {}
  if (key?.asymmetricKeyType !== 'ed25519') fail('VOLPLANE_UPDATE_KEY is not an Ed25519 private key.')
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  if (readFileSync('src/main/update-signature.ts', 'utf8').match(/PRODUCTION_KEY = '([^']+)'/)?.[1] !== publicKey)
    fail('VOLPLANE_UPDATE_KEY is not the key the app verifies updates with.')
  return { key, publicKey }
}

// ---- The previous release's Windows files --------------------------------------------------------

// Whether the Windows files in dir belong together, as one release published them: the feed names
// this installer by its hash, carries Volplane's signature, and the blockmap is there. Returns the
// Windows version the feed announces. (The signature itself is the app's to verify; main does.)
export function checkWindowsFiles(dir) {
  const files = WINDOWS.map((name) => join(dir, name))
  for (const file of files) if (!existsSync(file) || statSync(file).size === 0) fail(`${file} is missing or empty.`)
  const text = readFileSync(join(dir, 'latest.yml'), 'utf8')
  const windowsVersion = /^version: (\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1]
  if (!windowsVersion) fail('the carried latest.yml names no version.')
  if (!text.includes(`url: ${basename(setup)}`)) fail('the carried latest.yml does not name the installer.')
  if (!text.includes(`sha512: ${sha512Of(join(dir, basename(setup)))}`))
    fail('the carried latest.yml does not match the carried installer.')
  if (!/^volplaneSignature: [A-Za-z0-9+/]{86}==\s*$/m.test(text)) fail('the carried latest.yml carries no Volplane signature.')
  return windowsVersion
}

// Downloads the Windows files of the release GitHub serves as latest, which is the one the site and
// the Windows updater read now, into carryDir. Returns where they came from and their version. Until
// edgetr/volplane has a release of its own, that is the old repository's latest.
export function carryWindows() {
  rmSync(carryDir, { recursive: true, force: true })
  let repo = REPO,
    from = latestTag(REPO)
  if (!from) [repo, from] = [LEGACY, latestTag(LEGACY)]
  const have = from
    ? run('gh', ['release', 'view', from, '--repo', repo, '--json', 'assets', '--jq', '.assets[].name']).split('\n')
    : []
  const missing = WINDOWS.filter((name) => !have.includes(name))
  if (!from || missing.length)
    fail(
      `${from ? `${from} has` : 'there is no earlier release with'} no Windows files (missing: ${missing.join(', ')}); ` +
        'pass --no-windows to release macOS alone.'
    )
  mkdirSync(carryDir, { recursive: true })
  run('gh', ['release', 'download', from, '--repo', repo, '--dir', carryDir, ...WINDOWS.flatMap((name) => ['--pattern', name])])
  return { from, repo, windowsVersion: checkWindowsFiles(carryDir) }
}

// Windows installs up to 1.2.6 look only in the old repository, whose last release is the bridge.
// Until that release holds a Windows build of the bridge or later, a newer release would leave them
// behind for good (release:win for the bridge refuses once it is no longer the latest), so it waits.
export function bridgedWindowsVersion(feed) {
  return /^version:\s*['"]?([\d.]+)['"]?\s*$/m.exec(feed)?.[1] ?? null
}
function checkBridgeWindows() {
  const dir = join('release', 'bridge-check')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  run('gh', ['release', 'download', `v${BRIDGE}`, '--repo', LEGACY, '--dir', dir, '--pattern', basename(winFeed)])
  const windowsVersion = bridgedWindowsVersion(readFileSync(join(dir, basename(winFeed)), 'utf8'))
  rmSync(dir, { recursive: true, force: true })
  if (!windowsVersion || newer(`v${windowsVersion}`, `v${BRIDGE}`) > 0)
    fail(`${LEGACY}'s v${BRIDGE} still holds Windows ${windowsVersion ?? '(none)'}; run release:win for ${BRIDGE} first, or Windows installs before 1.3.0 never update.`)
}

// ---- Builds --------------------------------------------------------------------------------------

// The update feed electron-builder writes into the app names REPO, so the built app updates from it.
export const pointsAtReleases = (yml) => {
  const [owner, name] = REPO.split('/')
  return new RegExp(`^owner: ${owner}$`, 'm').test(yml) && new RegExp(`^repo: ${name}$`, 'm').test(yml)
}

function buildMac(clientId, identity, notaryAuth) {
  run('npm', ['run', 'package:mac'], { stdio: 'inherit' })
  bundleBuilt = true
  const modules = checkAsar(join(app, 'Contents/Resources/app.asar'), 'darwin-arm64.node')
  checkLoads(join(app, 'Contents/MacOS/Volplane'), resolve(app, 'Contents/Resources/app.asar'), modules)
  run('npm', ['run', 'harden:mac'], { stdio: 'inherit', env: { ...env, VOLPLANE_SIGN_IDENTITY: identity.hash } })
  // Read back from the signed app: fuses must stay sealed before notarization and publication.
  checkWindowsFuses(runPackageBin('@electron/fuses', 'electron-fuses', ['read', '--app', app],
    { env: { ...env, FORCE_COLOR: '0' } }), 'Mac')

  // The app updates only if it is the version released, carries the update config and is signed
  // by our Developer ID Application certificate.
  const plist = join(app, 'Contents/Info.plist')
  if (run('defaults', ['read', join(process.cwd(), plist), 'CFBundleShortVersionString']) !== version)
    fail('the built app has another version.')
  if (!pointsAtReleases(readFileSync(join(app, 'Contents/Resources/app-update.yml'), 'utf8')))
    fail('app-update.yml does not point at the releases repository.')
  if (!readFileSync(join(app, 'Contents/Resources/app.asar')).includes(clientId))
    fail('the built app does not embed the Google client.')
  run('codesign', ['--verify', '--deep', '--strict', app])
  // codesign -d writes what it finds to stderr; the CDHash line needs -vvv.
  const cdhash = (path) =>
    spawnSync('codesign', ['-d', '-vvv', path], { env, encoding: 'utf8' }).stderr.match(
      /^CDHash=([0-9a-f]+)$/m
    )?.[1]
  const signature = spawnSync('codesign', ['-d', '-vvv', '--entitlements', '-', '--xml', app], { env, encoding: 'utf8' })
  checkMacSignatureInfo(
    signature.stderr,
    signature.stdout,
    readFileSync('build/entitlements/volplane.plist', 'utf8'),
    identity.teamId
  )
  // Native SQLite binary must carry the same Developer ID Team ID and secure timestamp so Library
  // Validation allows it and Apple notarization accepts it.
  const nativeBinary = join(app, 'Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node')
  run('codesign', ['--verify', '--strict', nativeBinary])
  const nativeInfo = spawnSync('codesign', ['-d', '-vvv', nativeBinary], { env, encoding: 'utf8' }).stderr
  if (!new RegExp(`^TeamIdentifier=${identity.teamId}$`, 'm').test(nativeInfo) || !/^Timestamp=/m.test(nativeInfo))
    fail('the unpacked native SQLite binary is not properly signed with the Developer ID certificate and timestamp.')

  // Notarize and staple Volplane.app BEFORE creating the release zip and DMG so both Squirrel.Mac
  // updates and offline DMG installs carry a stapled Apple notarization ticket.
  if (notaryAuth) {
    const submission = 'release/Volplane-notarize.zip'
    rmSync(submission, { force: true })
    try {
      run('ditto', ['-c', '-k', '--keepParent', app, submission])
      notarizeArtifact(submission, notaryAuth)
    } finally {
      rmSync(submission, { force: true })
    }
    run('xcrun', ['stapler', 'staple', app], { stdio: 'inherit' })
    run('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' })
    run('spctl', ['--assess', '--type', 'execute', '--verbose=4', app], { stdio: 'inherit' })
  }

  run('rm', ['-f', zip, zipMap, dmg, `${dmg}.blockmap`, feed])
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip])
  writeBlockmap(zip, zipMap)

  // The disk image holds the signed (and stapled) app above, untouched (build.dmg in package.json
  // lays it out and keeps electron-builder from writing update info for it).
  const image = ['--prepackaged', app, '--mac', 'dmg', '--arm64', '--publish', 'never']
  run('npx', ['electron-builder', ...image], { stdio: 'inherit' })
  run('codesign', ['--force', '--sign', identity.hash, '--timestamp', dmg], { stdio: 'inherit' })
  run('codesign', ['--verify', '--strict', dmg])
  if (notaryAuth) {
    notarizeArtifact(dmg, notaryAuth)
    run('xcrun', ['stapler', 'staple', dmg], { stdio: 'inherit' })
    run('xcrun', ['stapler', 'validate', dmg], { stdio: 'inherit' })
    run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', dmg], {
      stdio: 'inherit'
    })
  }
  // A volume something still holds is detached by force after a few tries, and never left mounted.
  const detach = (mount) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const force = attempt === 3 ? ['-force'] : []
      if (spawnSync('hdiutil', ['detach', mount, '-quiet', ...force], { env }).status === 0) return
      spawnSync('sleep', ['1'])
    }
    fail(`could not unmount ${mount}; detach it with hdiutil.`)
  }
  const mount = run('mktemp', ['-d', '/tmp/volplane-dmg-XXXXXX'])
  let attached = false
  let same = false
  try {
    run('hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-mountpoint', mount])
    attached = true
    const inside = join(mount, 'Volplane.app')
    run('codesign', ['--verify', '--deep', '--strict', inside])
    if (notaryAuth) run('xcrun', ['stapler', 'validate', inside])
    same = !!cdhash(app) && cdhash(inside) === cdhash(app)
  } finally {
    if (attached) detach(mount)
    spawnSync('rmdir', [mount])
  }
  if (!same) fail('the disk image holds another app.')

  // The update feed comes last, so nothing built after it can replace it, and names the zip.
  const sha512 = sha512Of(zip)
  const name = basename(zip)
  const manifest = [
    `version: ${version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sha512}`,
    `    size: ${statSync(zip).size}`,
    `path: ${name}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    ''
  ].join('\n')
  writeFileSync(feed, manifest)
  console.log(
    `release: ${zip} (${megabytes(zip)}), ${zipMap}, ${dmg} and ${feed} are ready` +
      `${notaryAuth ? ' (Developer ID signed, notarized and stapled)' : ' (Developer ID signed; notarization skipped for dry run)'}.`
  )
  return manifest
}

// Windows, from the bundle package:mac built (same version, same Google client), or built here
// when only Windows is released. Its own latest.yml is written by electron-builder with the
// installer's hash. Hardened with the same fuses as the Mac app before the installer wraps it.
const WINDOWS_FUSES = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  EnableCookieEncryption: false
}
export function checkWindowsFuses(text, platform = 'Windows') {
  for (const [name, enabled] of Object.entries(WINDOWS_FUSES))
    if (!new RegExp(`^\\s*${name} is ${enabled ? 'Enabled' : 'Disabled'}\\s*$`, 'm').test(text))
      fail(`the ${platform} app has an unexpected ${name} fuse.`)
}
function buildWindows(clientId, { key, publicKey }, source) {
  const inherited = { stdio: 'inherit' }
  if (!bundleBuilt) {
    runPackageBin('typescript', 'tsc', ['--noEmit'], inherited)
    runPackageBin('electron-vite', 'electron-vite', ['build'], inherited)
  }
  const output = resolve('release')
  if (existsSync(output) && relative(output, realpathSync(output)))
    fail('release/ must not redirect build cleanup to another directory.')
  // Check every absolute target before recursively removing the previous Windows build. Nothing
  // else in release/, particularly the Mac artifacts, is removed.
  for (const file of [setup, setupMap, winFeed, winApp]) {
    const target = resolve(file), inside = relative(output, target)
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      fail(`refusing to remove a build outside ${output}.`)
    rmSync(target, { recursive: true, force: true })
  }
  runPackageBin('electron-builder', 'electron-builder', ['--win', 'dir', '--x64', '--publish', 'never', '-c.npmRebuild=false'], inherited)
  const executable = join(winApp, 'Volplane.exe')
  runPackageBin('@electron/fuses', 'electron-fuses', ['write', '--app', executable,
    ...Object.entries(WINDOWS_FUSES).map(([name, enabled]) => `${name}=${enabled ? 'on' : 'off'}`)], inherited)
  checkWindowsFuses(runPackageBin('@electron/fuses', 'electron-fuses', ['read', '--app', executable],
    { env: { ...env, FORCE_COLOR: '0' } }))
  runPackageBin('electron-builder', 'electron-builder', ['--win', 'nsis', '--x64', '--publish', 'never', '--prepackaged', winApp], inherited)
  if (!readFileSync(winFeed, 'utf8').startsWith(`version: ${version}\n`))
    fail('latest.yml names another version.')
  if (!readFileSync(winFeed, 'utf8').includes(`url: ${basename(setup)}`))
    fail('latest.yml does not name the installer.')
  if (!pointsAtReleases(readFileSync(join(winApp, 'resources/app-update.yml'), 'utf8')))
    fail('the Windows app-update.yml does not point at the releases repository.')
  if (!readFileSync(join(winApp, 'resources/app.asar')).includes(clientId))
    fail('the Windows app does not embed the Google client.')
  if (!existsSync(join(winApp, 'resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node')))
    fail('the Windows app lacks its SQLite binary.')
  checkAsar(join(winApp, 'resources/app.asar'), 'win32-x64.node')
  checkBlockmap(readFileSync(setupMap), statSync(setup).size)
  if (!readFileSync(join(winApp, 'resources/app.asar')).includes(publicKey))
    fail('the Windows app does not carry the update key.')
  const winSha = sha512Of(setup)
  if (!readFileSync(winFeed, 'utf8').includes(`sha512: ${winSha}`))
    fail('latest.yml does not match the installer.')
  // The same text src/main/update-signature.ts verifies (signedText).
  const signedText = Buffer.from(`Volplane update\n${version}\n${winSha}\n`)
  const updateSignature = sign(null, signedText, key).toString('base64')
  if (!verify(null, signedText, createPublicKey(key), Buffer.from(updateSignature, 'base64')))
    fail('the update signature does not verify.')
  writeFileSync(winFeed, readFileSync(winFeed, 'utf8').replace(/\n*$/, '\n') +
    `volplaneSignature: ${updateSignature}\n` + (source ? `volplaneSource: ${source}\n` : ''))
  console.log(`release: ${setup} (${megabytes(setup)}) and ${winFeed} are ready.`)
  return readFileSync(winFeed, 'utf8')
}

// ---- Publishing ----------------------------------------------------------------------------------

// What GitHub holds for a release must be the files sent, byte count for byte count.
export function checkAssets(release, files, repo = REPO) {
  const { assets } = JSON.parse(run('gh', ['release', 'view', release, '--repo', repo, '--json', 'assets']))
  const sizes = new Map(assets.map((asset) => [asset.name, asset.size]))
  for (const file of files)
    if (sizes.get(basename(file)) !== statSync(file).size)
      fail(`${release} in ${repo} does not hold ${basename(file)} as built.`)
}

// A new release for macOS (and, in both, Windows), or with the previous Windows files carried.
// The source tag goes to origin (edgetr/volplane) first, and its release is made on that tag
// (--verify-tag), so the binaries name the commit they were built from. The bridge's copy in the
// old repository, which holds no source, gets its own tag there from gh.
function publishNew(files) {
  run('git', ['tag', tag])
  run('git', ['push', 'origin', tag])
  for (const [index, repo] of repos().entries()) {
    try {
      run('gh', ['release', 'create', tag, ...files, '--repo', repo, '--title', `Volplane ${version}`, '--notes-file', releaseNotes,
        ...(repo === REPO ? ['--verify-tag'] : [])])
    } catch (error) {
      if (index === 0) throw error
      fail(`${tag} is published in ${repos()[0]} but not in ${repo} (${error.message}); create it there by hand with the same files.`)
    }
    console.log(`release: published ${tag}: https://github.com/${repo}/releases/tag/${tag}`)
  }
}

// The Windows files of a release replaced by the ones just built; the Mac files stay as they are.
// The installer and its blockmap go first and the feed last, so a Windows app never reads a feed
// for an installer that isn't there yet.
const releaseAssets = (repo = REPO) => JSON.parse(run('gh', ['api', `repos/${repo}/releases/tags/${tag}`])).assets
// The Mac assets of this version's release in each repository it goes to, before Windows changes them.
const macSnapshots = () => Object.fromEntries(repos().map((repo) => [repo, macAssetSnapshot(releaseAssets(repo))]))
export function macAssetSnapshot(assets) {
  for (const name of [basename(zip), basename(dmg), basename(feed)])
    if (!assets.some((asset) => asset.name === name)) fail(`${tag} is missing its Mac asset ${name}.`)
  return assets.filter((asset) => !WINDOWS.includes(asset.name))
    .map(({ name, id, size, digest }) => ({ name, id, size, digest: digest ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
export function checkMacAssets(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(macAssetSnapshot(after)))
    fail(`${tag}'s Mac assets changed; stop and inspect the release.`)
}
export function replaceWindows(source = null, preservedMacAssets = macSnapshots()) {
  for (const repo of repos()) {
    try {
      run('gh', ['release', 'upload', tag, setup, setupMap, '--repo', repo, '--clobber'])
      run('gh', ['release', 'upload', tag, winFeed, '--repo', repo, '--clobber'])
    } catch (error) {
      fail(`${tag} in ${repo} may be missing Windows files (${error.message}); run release:win again.`)
    }
    console.log(`release: replaced the Windows files of ${tag} in ${repo}.`)
    const body = run('gh', ['release', 'view', tag, '--repo', repo, '--json', 'body', '--jq', '.body'])
    if (NOTE.test(body) || source) {
      writeFileSync(releaseNotes, source ? withWindowsSource(body, source) : withoutWindowsNote(body))
      run('gh', ['release', 'edit', tag, '--repo', repo, '--notes-file', releaseNotes])
      console.log(`release: updated the Windows notes for ${tag} in ${repo}.`)
    }
    checkAssets(tag, [setup, setupMap, winFeed], repo)
    checkMacAssets(preservedMacAssets[repo], releaseAssets(repo))
  }
}

// The releases repository keeps the newest KEEP releases, so a user can go back a little but not
// far. Older ones go once this release is the one GitHub serves as latest and holds every file it
// serves (the feeds name files by their own release, so nothing refers into an older one; the
// release the Windows files were carried from is kept regardless). A failure here leaves them and
// never undoes the release.
const KEEP = 3
const order = (name) => (/^v(\d+)\.(\d+)\.(\d+)$/.exec(name) ?? []).slice(1).map(Number)
const newer = (a, b) => {
  const [x, y] = [order(a), order(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]
  return 0
}
export function removeOld(keep) {
  try {
    // GitHub can take a moment to serve a new release as the latest.
    let latest = ''
    for (let attempt = 0; attempt < 5 && latest !== tag; attempt++) {
      if (attempt) spawnSync('sleep', ['3'])
      latest = latestTag()
    }
    if (latest !== tag) throw new Error(`latest is ${latest}, not ${tag}`)
    const list = ['api', '--paginate', `repos/${REPO}/releases?per_page=100`]
    const tags = run('gh', [...list, '--jq', '.[] | select(.draft | not) | .tag_name'])
      .split('\n')
      .filter((name) => order(name).length === 3)
      .sort(newer)
    if (tags[0] !== tag) throw new Error(`the newest release is ${tags[0]}, not ${tag}`)
    // Each removal stands alone: gh deletes the release, then its tag, so one that fails partway may
    // leave a tag without a release, which this list can't see next time.
    for (const old of tags.slice(KEEP)) {
      if (old === keep) continue
      try {
        // The tag stays: it is the public source of that version.
        run('gh', ['release', 'delete', old, '--repo', REPO, '--yes'])
        console.log(`release: removed ${old}`)
      } catch (error) {
        console.error(`release: couldn't fully remove ${old} (${error.message}); check it by hand.`)
      }
    }
  } catch (error) {
    console.error(`release: kept the older releases (${error.message}); remove them by hand.`)
  }
}

// ---- Modes ---------------------------------------------------------------------------------------

export function main(argv) {
  const { mode, dry, noWindows, skipNotarize, windowsSource } = parseArgs(argv)
  const mac = mode !== 'win'
  const windows = mode !== 'mac'

  // An explicit source always undergoes the same checks, including on a dry run.
  const source = !dry || windowsSource ? checkSource(mode, windowsSource) : null
  let macIdentity = null
  let notaryAuth = null
  if (mac) {
    if (!existsSync(notes)) fail(`write ${notes} first.`)
    if (version !== BRIDGE) checkBridgeWindows()
    for (const repo of repos()) if (released(tag, repo)) fail(`${tag} is already released in ${repo}.`)
    macIdentity = resolveMacSigningIdentity(run('security', ['find-identity', '-v', '-p', 'codesigning']))
    if (!skipNotarize) {
      notaryAuth = resolveNotaryAuth()
      checkNotaryCredentials(notaryAuth)
    }
  } else {
    // Windows follows a release: its files replace the carried ones in the version's own release,
    // which must also be the latest, since that is the one the site and the Windows updater read.
    for (const repo of repos()) {
      if (!released(tag, repo)) fail(`${tag} is not released in ${repo} yet; release:mac comes first.`)
      const latest = latestTag(repo)
      if (latest !== tag)
        fail(`${tag} is not the latest release in ${repo} (${latest || 'none'} is), so Windows users would never see its files.`)
    }
  }
  const preservedMacAssets = !mac ? macSnapshots() : null
  const clientId = readGoogleClient()
  const signing = windows ? readUpdateKey() : null
  // Fetched before the long build, so a missing Windows version stops the release early.
  const carried = mac && !windows && !noWindows ? carryWindows() : null

  const manifest = mac ? buildMac(clientId, macIdentity, notaryAuth) : null
  const winManifest = windows ? buildWindows(clientId, signing, source) : null

  const files = [
    ...(mac ? [zip, zipMap, dmg, feed] : []),
    ...(windows ? [setup, setupMap, winFeed] : []),
    ...(carried ? WINDOWS.map((name) => join(carryDir, name)) : [])
  ]
  if (carried) {
    console.log(`release: Windows files of ${carried.from} (Windows ${carried.windowsVersion}) are carried over.`)
  } else if (mac && !windows) console.log('release: no Windows files go into this release.')
  if (dry) {
    console.log(`release: dry run; would publish ${files.map((file) => basename(file)).join(', ')}.`)
    return
  }
  if (manifest && readFileSync(feed, 'utf8') !== manifest) fail(`${feed} changed after it was written.`)
  if (winManifest && readFileSync(winFeed, 'utf8') !== winManifest) fail(`${winFeed} changed after it was written.`)

  if (!mac) {
    replaceWindows(source, preservedMacAssets)
    return
  }
  const text = readFileSync(notes, 'utf8')
  if (carried) {
    if (checkWindowsFiles(carryDir) !== carried.windowsVersion) fail('the carried Windows files changed.')
    writeFileSync(releaseNotes, withWindowsNote(text, carried.windowsVersion))
  } else writeFileSync(releaseNotes, text)
  publishNew(files)
  try {
    for (const repo of repos()) checkAssets(tag, files, repo)
  } catch (error) {
    fail(`${error.message} The older releases were kept.`)
  }
  rmSync(carryDir, { recursive: true, force: true })
  // Only edgetr/volplane is pruned; the old repository keeps the bridge and what came before it.
  removeOld(carried?.repo === REPO ? carried.from : undefined)
}

// Runs when started as a script (npm run release...), not when a harness imports its functions.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error
    console.error(`release: ${error.message}`)
    process.exit(1)
  }
}
