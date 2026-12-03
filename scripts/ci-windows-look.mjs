// Opens the packaged Windows app (release/win-unpacked) on an empty profile and saves screenshots of
// its first window, in light and dark, so a Windows check on a machine nobody sits at can still be
// looked at. Used by .github/workflows/windows.yml; the profile and pictures go to the folder given.
import { _electron as electron } from '@playwright/test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'

const out = resolve(process.argv[2] ?? 'look')
mkdirSync(out, { recursive: true })
const profile = mkdtempSync(join(out, 'profile-'))
const env = { ...process.env, VOLPLANE_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
const app = await electron.launch({ executablePath: resolve('release/win-unpacked/Volplane.exe'), args: [], env })
try {
  const page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  await page.waitForTimeout(2000)
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(out, `first-run-${scheme}.png`) })
  }
  const version = await app.evaluate(({ app }) => app.getVersion())
  const name = await app.evaluate(({ app }) => app.getName())
  console.log(`Opened Volplane ${version} as "${name}"; screenshots in ${out}`)
} finally {
  await app.close()
}
