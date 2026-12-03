// Live: Settings → Advanced → Writing → Learn for the account on screen, through the app's own
// bridge, on a private profile copy. It saves nothing: a learned style is only proposed.
// VOLPLANE_USER_DATA     a private profile (on macOS a cache-only copy of mail.sqlite3 is enough)
// VOLPLANE_TEST_CACHE_DIRECTORY  where the cache and ai-provider-trace.jsonl live (the trace holds
//                        token counts, never text)
// VOLPLANE_AI_KEY_FILE   optional: a file holding the provider key, set in this profile first; the
//                        key is never printed. Without it the profile's own saved key is used.
// VOLPLANE_EXECUTABLE    optional: a packaged app; otherwise the build in out/.
// node tests/live/style-check.mjs <provider> <model>
// Prints the run's state, its sample and people counts, whether a style came back, its error, and
// the output tokens the provider reported, never mail text.
import { _electron as electron } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [provider, model] = process.argv.slice(2)
const data = process.env.VOLPLANE_USER_DATA
const cache = process.env.VOLPLANE_TEST_CACHE_DIRECTORY
if (!provider || !model || !data || !cache) {
  console.error('Usage: VOLPLANE_USER_DATA=… VOLPLANE_TEST_CACHE_DIRECTORY=… node tests/live/style-check.mjs <provider> <model>')
  process.exit(2)
}
const env = { ...process.env }
// T3 and other Electron hosts set this, which would start the app as plain Node.
delete env.ELECTRON_RUN_AS_NODE
const app = await electron.launch({
  ...(process.env.VOLPLANE_EXECUTABLE
    ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args: ['--use-mock-keychain'] }
    : { args: [resolve('out/main/index.js'), '--use-mock-keychain'] }),
  env
})
const trace = join(cache, 'ai-provider-trace.jsonl')
const traced = () => (existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).length : 0)
let code = 1
try {
  const page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  const accountId = await page.waitForFunction(() => window.volplane.snapshot({}).then((value) => value.status?.account?.id ?? null), null, { timeout: 60000 }).then((handle) => handle.jsonValue())
  const keyFile = process.env.VOLPLANE_AI_KEY_FILE
  if (keyFile) await page.evaluate((input) => window.volplane.aiSetKey(input), { provider, key: readFileSync(keyFile, 'utf8').trim() })
  await page.evaluate((input) => window.volplane.aiProvider(input), { provider })
  await page.waitForFunction(() => window.volplane.aiStatus({}).then((value) => value.models.length > 0), null, { timeout: 60000 })
  await page.evaluate((input) => window.volplane.aiModel(input), { slug: model })
  const listed = (await page.evaluate(() => window.volplane.aiStatus({}))).models.find((value) => value.slug === model)
  const before = traced()
  const started = Date.now()
  await page.evaluate((input) => window.volplane.aiLearnStyle(input), { accountId })
  const run = await page
    .waitForFunction(
      (id) => window.volplane.aiStatus({ accountId: id }).then((value) => (['completed', 'failed', 'cancelled'].includes(value.style?.state ?? '') ? value.style : null)),
      accountId,
      { timeout: 12 * 60000, polling: 1000 }
    )
    .then((handle) => handle.jsonValue())
  const usage = existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').slice(before).map((line) => JSON.parse(line)).filter((row) => row.operation === 'usage').map((row) => row.usage)
    : []
  console.log(
    JSON.stringify(
      {
        provider,
        model,
        listedOutput: listed?.output ?? null,
        state: run.state,
        samples: run.samples,
        people: run.people,
        style: run.draft ? { promptCharacters: run.draft.prompt.length, audiences: run.draft.audiences.length, summaryCharacters: run.draft.summary.length } : null,
        error: run.error,
        seconds: Math.round((Date.now() - started) / 1000),
        usage
      },
      null,
      2
    )
  )
  code = run.state === 'completed' && run.draft ? 0 : 1
} finally {
  await app.close()
}
process.exit(code)
