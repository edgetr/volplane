// electron-builder's afterPack hook: runs on the unpacked app before it is signed or archived.
const { rm, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { serializeToYaml } = require('builder-util')
const { getAppUpdatePublishConfiguration } = require('app-builder-lib/out/publish/PublishManager')

// electron-builder writes app-update.yml, where electron-updater finds the releases, only into zip,
// dmg and NSIS builds. The local `--dir` builds (npm run package:mac, package:win) get the same
// file here, made from the same `publish` entry in package.json.
async function appUpdateConfig(context) {
  const config = await getAppUpdatePublishConfiguration(context.packager, null, context.arch, false)
  if (!config) return
  await writeFile(
    path.join(context.packager.getResourcesDir(context.appOutDir), 'app-update.yml'),
    serializeToYaml(config)
  )
}

// SwiftShader is Chromium's software Vulkan, for WebGL and WebGPU with no usable GPU. Volplane draws
// neither (the PDF preview is a 2D canvas, which Skia draws on the CPU without it), and every Apple
// Silicon Mac has Metal, so the Mac build leaves it out (16 MB). Windows keeps it until a Windows
// machine shows the app draws the same without it.
async function dropSwiftShader(context) {
  if (context.electronPlatformName !== 'darwin') return
  const libraries = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries'
  )
  for (const file of ['libvk_swiftshader.dylib', 'vk_swiftshader_icd.json']) await rm(path.join(libraries, file))
}

exports.default = async function afterPack(context) {
  if (!['darwin', 'win32'].includes(context.electronPlatformName)) return
  await appUpdateConfig(context)
  await dropSwiftShader(context)
}
