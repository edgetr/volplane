// Live, owner at the Mac: Claude reads Volplane's prompts back from its cache. Four small requests
// through the Anthropic adapter, with the Ask AI instructions and tools (about 5,000 tokens):
//   1 first       writes tools and instructions to the cache
//   2 same prefix reads them back
//   3 follow-up   reads them and writes the end of the earlier turns
//   4 next one    reads the earlier turns back as well
//   5 tool round  may call tools: writes the conversation's end
//   6 next round  reads that round back with its tool result
// Run through tests/live/prompt-cache-check.mjs. The key is ANTHROPIC_API_KEY when set (pass it
// straight from where it is kept, never through a file); otherwise the Anthropic key saved in
// Settings > AI (shared or an account's own), read from Volplane's store in this process: macOS
// asks once to let `security` read "Volplane Safe Storage"; click Allow. The key and the password
// never leave memory; only token counts are printed. The prompts are fictional and carry no mail. On Claude
// Haiku 5.5 the run costs well under a cent. Exits non-zero if the cache is not read.
import { spawnSync } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { streamAnthropic } from '../../src/main/ai/anthropic'
import { observeAiRequests, type AiTrace } from '../../src/main/ai/errors'
import type { AiTurn } from '../../src/main/ai/sse'
import { instructions } from '../../src/main/ai/tasks'
import { TOOL_SPECS } from '../../src/main/ai/tools'

// Electron's safeStorage format, as src/main/auth/keychain.ts reads it, without Electron.
function unseal(password: string, value: Buffer) {
  const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  return Buffer.concat([decipher.update(value.subarray(3)), decipher.final()]).toString('utf8')
}
type Keys = { anthropic: { key: string } | null }
function anthropicKey() {
  const read = spawnSync('security', ['find-generic-password', '-s', 'Volplane Safe Storage', '-a', 'Volplane Key', '-w'], {
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  if (read.status !== 0 || !read.stdout.length) throw new Error('The keychain gave no password (the dialog was declined or not answered within 2 minutes).')
  const store = join(homedir(), 'Library', 'Application Support', 'Volplane', 'ai-keys.encrypted')
  const vault = JSON.parse(unseal(read.stdout.toString().replace(/\n$/, ''), readFileSync(store))) as {
    keys: Keys
    accounts?: Record<string, { keys: Keys }>
  }
  const key = [vault.keys, ...Object.values(vault.accounts ?? {}).map((profile) => profile.keys)].find((keys) => keys.anthropic)?.anthropic?.key
  if (!key) throw new Error('No Anthropic key is saved in Volplane.')
  return key
}

async function main() {
  const model = process.argv[2] || 'claude-haiku-5-5'
  // A variable that is set but empty means the key was not found where it was read from: stop
  // rather than ask the keychain instead.
  if (process.env.ANTHROPIC_API_KEY === '') throw new Error('ANTHROPIC_API_KEY is empty.')
  const key = process.env.ANTHROPIC_API_KEY ?? anthropicKey()
  const traces: AiTrace[] = []
  observeAiRequests((event) => traces.push(event))
  const system = instructions('ask', [], undefined, { provider: 'Anthropic', model }, true)
  const usages: NonNullable<AiTrace['usage']>[] = []
  const ask = async (label: string, input: AiTurn[], choice: 'auto' | 'none' = 'none') => {
    let text = ''
    const outcome = await streamAnthropic(
      key, model, 'default', system, input, new AbortController().signal,
      { text: (delta) => void (text += delta), reasoning: () => {} },
      fetch,
      { specs: TOOL_SPECS, choice }
    )
    const usage = traces.filter((event) => event.operation === 'usage').at(-1)?.usage
    if (!usage || outcome.state !== 'completed') throw new Error(`${label}: the request ended ${outcome.state}.`)
    usages.push(usage)
    console.log(label.padEnd(14), JSON.stringify(usage))
    return { text: text.trim() || 'OK.', outcome }
  }
  console.log('model', model)
  const first: AiTurn = { role: 'user', content: 'This is a fictional test with no mail. Reply with just: OK.' }
  const answer = (await ask('1 first', [first])).text
  await ask('2 same prefix', [first])
  const second: AiTurn = { role: 'user', content: 'Still a fictional test. Reply with just: OK again.' }
  const earlier: AiTurn[] = [first, { role: 'assistant', content: answer }, second]
  const again = (await ask('3 follow-up', earlier)).text
  await ask('4 next one', [...earlier, { role: 'assistant', content: again }, { role: 'user', content: 'Last fictional test. Reply with just: done.' }])
  // A round that may call tools, then the round after it with the tool's (fictional) result.
  const question: AiTurn = { role: 'user', content: 'Fictional tool test: call list_pending once with no arguments, then reply with just: done.' }
  const round = (await ask('5 tool round', [question], 'auto')).outcome
  const calls = round.calls ?? []
  if (calls.length)
    await ask('6 next round', [
      question,
      { role: 'assistant', content: '', calls, native: round.native },
      { role: 'tool', results: calls.map((call) => ({ id: call.id, name: call.name, content: '{"drafts":[],"timers":[]}' })) }
    ], 'auto')
  const [one, two, , four, five, six] = usages
  const checks: [string, boolean][] = [
    ['the first request wrote tools and instructions to the cache', !!one && one.cacheWrite > 0],
    ['the same prefix was read back', !!one && !!two && two.cacheRead > 0 && two.cacheRead >= one.cacheWrite],
    ['the next question read the earlier turns back too', !!two && !!four && four.cacheRead > two.cacheRead],
    ['the tool round was called and the round after it read it back', !!five && !!six && six.cacheRead > five.cacheRead]
  ]
  for (const [check, ok] of checks) console.log(ok ? 'PASS' : 'FAIL', check)
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
}
main().catch((error: unknown) => {
  // A provider error names its status and code only; the key is never part of it.
  console.log('FAIL', error instanceof Error ? error.message.slice(0, 300) : 'the check stopped')
  process.exit(1)
})
