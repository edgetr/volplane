// @vitest-environment node
// What Volplane does at rest: the badge is redrawn only when its count changes, and the user's
// coding agents are looked for (a login shell) only when they are turned on or their settings open.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, dialog: {}, Notification: {}, session: {}, shell: {} }))
const detect = vi.hoisted(() => ({ shellEnv: vi.fn(async () => ({ ...process.env })), detectAgents: vi.fn(async () => ({ claude: null, codex: null })) }))
vi.mock('../src/main/agents/detect', async (original) => ({ ...(await original<object>()), ...detect }))
const { Desktop } = await import('../src/main/desktop')
const { CodingAgents } = await import('../src/main/agents')
const { MailRepository } = await import('../src/data/repository')
const { defaultAgentSettings } = await import('../src/main/agents/types')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const open = () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-idle-'))
  dirs.push(dir)
  const repo = new MailRepository(join(dir, 'mail.sqlite3'))
  repo.setAccount({ id: 'idle-account', email: 'owner@example.invalid', name: 'Owner' })
  return { repo, dir }
}

it('sets the badge only when the unread count changes', () => {
  const { repo } = open()
  const badges: number[] = []
  const desktop = new Desktop(repo, () => {}, undefined, (count) => badges.push(count))
  for (let index = 0; index < 5; index++) desktop.badge('idle-account')
  expect(badges).toEqual([0])
  repo.commit('idle-account', [{ id: 't', messages: [{ id: 'm', threadId: 't', from: 'Ada <ada@example.invalid>', to: 'owner@example.invalid', subject: 'S', date: Date.now(), labels: ['INBOX', 'UNREAD'], text: 'Hi', html: '', attachments: [] }] }], [], { cursor: '1', lastSync: 1 })
  desktop.badge('idle-account')
  desktop.badge('idle-account')
  expect(badges).toEqual([0, 1])
  desktop.saveSettings({ ...desktop.settings(), badge: false })
  desktop.badge('idle-account')
  expect(badges).toEqual([0, 1, 0])
  repo.close()
})

it('never looks for coding agents at start, or for Volplane AI while they are off', async () => {
  const { repo, dir } = open()
  const agents = new CodingAgents(repo, () => {}, () => {}, { tasksFolder: join(dir, 'agent-tasks') })
  agents.snapshot()
  expect(await agents.ready()).toEqual([])
  expect(detect.shellEnv).not.toHaveBeenCalled()
  expect(detect.detectAgents).not.toHaveBeenCalled()
  // Turned on: Volplane AI looks once, and later asks reuse what was found.
  const settings = defaultAgentSettings()
  repo.saveSetting('coding-agents', { ...settings, agents: { ...settings.agents, claude: { ...settings.agents.claude, enabled: true } } })
  await agents.ready()
  await agents.ready()
  expect(detect.detectAgents).toHaveBeenCalledTimes(1)
  await agents.stop()
  repo.close()
})
