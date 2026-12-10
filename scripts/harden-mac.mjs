// Hardens a packaged macOS Volplane.app (Electron fuses) and signs every nested Mach-O binary,
// framework, helper app and the top-level bundle inside-out with Hardened Runtime.
//
// Official releases (scripts/release.mjs) pass a Developer ID Application identity via
// VOLPLANE_SIGN_IDENTITY: every binary is signed with --timestamp, --options runtime, and
// build/entitlements/volplane.plist (allow-jit only; Library Validation stays enabled because
// every framework and native .node module shares the same Apple Team ID).
//
// Local self-built copies run `npm run harden:mac` without VOLPLANE_SIGN_IDENTITY, which ad-hoc
// signs (`-`) with build/entitlements/volplane-adhoc.plist (adding disable-library-validation
// because ad-hoc signatures have no Team ID).
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca  // FAT_CIGAM_64
])
const FAT_MAGIC = 0xcafebabe
const FAT_CIGAM = 0xbebafeca

export function isMachO(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const header = Buffer.alloc(8)
    const read = readSync(fd, header, 0, 8, 0)
    if (read < 4) return false
    const magic = header.readUInt32BE(0)
    if (MACHO_MAGICS.has(magic)) return true
    // Distinguish Mach-O universal binary (nfat_arch <= 20) from Java class file (version >= 45).
    if (read >= 8 && magic === FAT_MAGIC) return header.readUInt32BE(4) > 0 && header.readUInt32BE(4) <= 20
    if (read >= 8 && magic === FAT_CIGAM) return header.readUInt32LE(4) > 0 && header.readUInt32LE(4) <= 20
    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function depth(filePath) {
  return filePath.split(sep).length
}

function plistExecutable(plistPath) {
  try {
    const xml = readFileSync(plistPath, 'utf8')
    const match = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

// Walks `appPath/Contents` without following symlinks and returns nested targets in strict
// inside-out signing order: standalone Mach-O binaries -> .framework bundles -> nested .app
// bundles -> top-level .app bundle.
export function collectSignTargets(appPath) {
  const root = resolve(appPath)
  const contents = join(root, 'Contents')
  const binaries = []
  const frameworks = []
  const nestedApps = []
  const bundleMains = new Set()

  const recordBundleMain = (bundlePath) => {
    const ext = extname(bundlePath)
    if (ext === '.app') {
      const execName = plistExecutable(join(bundlePath, 'Contents', 'Info.plist'))
      if (execName) bundleMains.add(join(bundlePath, 'Contents', 'MacOS', execName))
    } else if (ext === '.framework') {
      const versionA = join(bundlePath, 'Versions', 'A')
      const execName = plistExecutable(join(versionA, 'Resources', 'Info.plist')) ?? basename(bundlePath, '.framework')
      bundleMains.add(join(versionA, execName))
    }
  }
  recordBundleMain(root)

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        const ext = extname(full)
        if (ext === '.app' || ext === '.framework') recordBundleMain(full)
        walk(full)
        if (ext === '.framework') frameworks.push(full)
        else if (ext === '.app') nestedApps.push(full)
      } else if (stat.isFile()) {
        if (isMachO(full)) binaries.push(full)
      }
    }
  }
  walk(contents)

  const deepestFirst = (a, b) => depth(b) - depth(a) || a.localeCompare(b)
  const standalone = binaries.filter((file) => !bundleMains.has(file)).sort(deepestFirst)
  frameworks.sort(deepestFirst)
  nestedApps.sort(deepestFirst)
  return { standalone, frameworks, nestedApps, app: root }
}

function runPackageBin(packageName, binName, args) {
  const manifest = require.resolve(`${packageName}/package.json`)
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'))
  const entry = typeof bin === 'string' ? bin : bin?.[binName]
  if (typeof entry !== 'string') throw new Error(`${packageName} has no installed ${binName} entrypoint.`)
  execFileSync(process.execPath, [resolve(dirname(manifest), entry), ...args], { stdio: 'inherit' })
}

export function hardenAndSignMac({
  app = 'release/mac-arm64/Volplane.app',
  identity = process.env.VOLPLANE_SIGN_IDENTITY || '-',
  entitlements
} = {}) {
  const appPath = resolve(app)
  if (!existsSync(appPath)) throw new Error(`App bundle not found at ${appPath}.`)

  const adhoc = identity === '-'
  const entitlementsPath = resolve(
    entitlements ?? (adhoc ? 'build/entitlements/volplane-adhoc.plist' : 'build/entitlements/volplane.plist')
  )
  if (!existsSync(entitlementsPath)) throw new Error(`Entitlements plist not found at ${entitlementsPath}.`)

  runPackageBin('@electron/fuses', 'electron-fuses', [
    'write',
    '--app',
    appPath,
    'RunAsNode=off',
    'EnableNodeOptionsEnvironmentVariable=off',
    'EnableNodeCliInspectArguments=off',
    'EnableEmbeddedAsarIntegrityValidation=on',
    'OnlyLoadAppFromAsar=on',
    'EnableCookieEncryption=off'
  ])

  const targets = collectSignTargets(appPath)
  const sign = (target, withEntitlements) => {
    const args = ['--force', '--sign', identity, '--options', 'runtime']
    if (!adhoc) args.push('--timestamp')
    if (withEntitlements) args.push('--entitlements', entitlementsPath)
    args.push(target)
    execFileSync('codesign', args, { stdio: 'inherit' })
  }

  for (const file of targets.standalone) sign(file, false)
  for (const framework of targets.frameworks) sign(framework, false)
  for (const helperApp of targets.nestedApps) sign(helperApp, true)
  sign(targets.app, true)

  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  hardenAndSignMac()
}
