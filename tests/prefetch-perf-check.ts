// Main-thread blocking while prefetching 50 whole conversations: the real Gmail adapter, quota lane
// and Prefetch over a local fake of Gmail (tests/fake-gmail.ts), with each message's text and HTML
// taken from a private, cache-only copy of a real cache, so decoding and storing see real mail.
// Supplemental: no network. Not part of `npm run test:native`; it reads the cache path from its
// arguments and writes only into the private directory it is given (0700), never into the checkout.
// Usage (after `npx vite build --config tests/native.config.ts`):
//   ELECTRON_RUN_AS_NODE=1 electron out-tests/prefetch-perf-check.cjs <private-dir> <cache-only mail.sqlite3> [label] [newest|largest]
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'
import { Gmail } from '../src/main/mail/gmail'
import { SyncCoordinator } from '../src/main/mail/sync'
import { Backfill, Prefetch } from '../src/main/mail/backfill'
import { QUOTA, type Priority } from '../src/main/mail/quota'
import { FakeGmail } from './fake-gmail'

// `largest` takes the 50 largest conversations instead of the newest.
const [directory, source, label = 'run', pick = 'newest'] = process.argv.slice(2)
if (!directory || !source) throw new Error('Usage: prefetch-perf-check <private-dir> <mail.sqlite3> [label]')
mkdirSync(directory, { recursive: true, mode: 0o700 })
chmodSync(directory, 0o700)
Object.assign(QUOTA, { perMinute: 10_000_000, burst: 1_000_000, background: { perMinute: 10_000_000, burst: 1_000_000 } })

const account = { id: 'perf_prefetch', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' as const }
const fake = new FakeGmail(account.email)
// Each answer arrives in a later turn of the event loop, as one from the network does, so the work
// between answers shows as the stretches it holds the main thread for.
globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
  await new Promise((resolve) => setTimeout(resolve, 2))
  return (fake.fetch as typeof fetch)(...args)
}) as typeof fetch
// The newest 50 conversations the copy holds whole, every message with its own text and HTML.
const cache = new Database(source, { readonly: true })
const threads = cache
  .prepare(
    `SELECT thread_id AS id FROM messages WHERE json_extract(data,'$.partial') IS NULL GROUP BY thread_id ORDER BY ${pick === 'largest' ? 'sum(length(data))' : 'max(date)'} DESC LIMIT 50`
  )
  .all() as { id: string }[]
let messages = 0,
  bytes = 0
for (const [index, { id }] of threads.entries()) {
  const rows = cache.prepare(`SELECT data FROM messages WHERE thread_id=? ORDER BY date`).all(id) as { data: string }[]
  for (const [at, { data }] of rows.entries()) {
    const message = JSON.parse(data) as { text?: string; html?: string; subject?: string; from?: string; to?: string }
    const text = message.text || ' ',
      html = message.html || `<p>${text}</p>`
    bytes += text.length + html.length
    messages++
    fake.add({
      id: `t${index}m${at}`,
      threadId: `t${index}`,
      from: message.from || 'Sender <sender@example.invalid>',
      to: account.email,
      subject: message.subject || 'Subject',
      date: Date.now() - index * 3600000 - (rows.length - at) * 60000,
      labels: ['INBOX', 'UNREAD'],
      text,
      html
    })
  }
}
cache.close()

const work = mkdtempSync(join(directory, 'prefetch-'))
const repo = new MailRepository(join(work, 'mail.sqlite3'))
const lifetime = new AbortController()
const gmail = (signal: AbortSignal, priority: Priority | (() => Priority) = 'user') =>
  new Gmail(async () => 'token', AbortSignal.any([signal, lifetime.signal]), account.id, priority)
const tasks = new Set<Promise<void>>()
const run = (task: (signal: AbortSignal) => Promise<void>) => {
  const value = task(lifetime.signal)
  tasks.add(value)
  return value.finally(() => tasks.delete(value))
}
const idle = async () => {
  while (tasks.size) await Promise.allSettled([...tasks])
}

async function main() {
  repo.setAccount(account)
  await new SyncCoordinator(repo, gmail(lifetime.signal, 'sync'), account, lifetime.signal).refresh()
  new Backfill(repo, account.id, (signal, priority) => gmail(signal, priority), () => {}, run).start()
  await idle()
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  // Every stretch the main thread held on to, found by a 1 ms timer that came late.
  const blocks: number[] = []
  let last = performance.now()
  const probe = setInterval(() => {
    const now = performance.now()
    if (now - last > 20) blocks.push(now - last)
    last = now
  }, 1)
  histogram.enable()
  const started = performance.now()
  new Prefetch(repo, account.id, (signal, priority) => gmail(signal, priority), () => {}, run).fill()
  await idle()
  const elapsed = performance.now() - started
  histogram.disable()
  clearInterval(probe)
  const whole = threads.filter((_, index) => !repo.thread(account.id, `t${index}`)!.messages.some((message) => message.partial)).length
  console.log(
    JSON.stringify({
      label,
      conversations: whole,
      messages,
      bodyMB: +(bytes / 1048576).toFixed(1),
      elapsedMs: Math.round(elapsed),
      delayP99Ms: +(histogram.percentile(99) / 1e6).toFixed(1),
      delayMaxMs: +(histogram.max / 1e6).toFixed(1),
      blocksOver20Ms: blocks.length,
      longestBlockMs: Math.round(Math.max(0, ...blocks))
    })
  )
  lifetime.abort()
  repo.close()
  rmSync(work, { recursive: true, force: true })
}
void main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
