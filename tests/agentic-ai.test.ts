// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix as posixPath, sep, win32 } from 'node:path'
import { homedir } from 'node:os'
import { splitNext, type AiFiles, type AiMessageProposal } from '../src/shared/ai'
import { makeDraft } from '../src/main/ai/actions'
import { defaultAgentSettings } from '../src/shared/agents'
import type { MailRepository } from '../src/data/repository'
import type { Message, Thread } from '../src/shared/contracts'
import { addFileFolder, checkFile, defaultFolders, fileRoot, fileSettings, findFiles, readApproved, saveFileSettings } from '../src/main/ai/files'
import { candidates, parseAnswer, repliesToSender, saveDraftingSettings } from '../src/main/ai/drafting'
import { knownIds, runTool, type AiMail, type ToolScope } from '../src/main/ai/tools'

// Volplane AI's new reach: files on the Mac, background drafting and coding tasks. Synthetic mail
// and temporary folders only.
const dirs: string[] = []
// A file symbolic link on Windows needs Developer Mode; without it the link cases are skipped there.
const fileLink = (target: string, path: string) => {
  try {
    symlinkSync(target, path)
    return true
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false
    throw error
  }
}
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-agentic-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('a suggested next step never carries an address or a link, and the block leaves the answer', () => {
  const { text, next } = splitNext(
    'Done.\n<next>\n- Tell them it is fixed\n- Email bob@evil.example\n- Open https://x.example\n2. Remind me Friday\n</next>'
  )
  expect(text).toBe('Done.')
  expect(next).toEqual(['Tell them it is fixed', 'Remind me Friday'])
  expect(splitNext('No steps here.').next).toEqual([])
})

it('files are found by name only inside the allowed folders, never through links or hidden files', async () => {
  const allowed = temp(),
    outside = temp()
  mkdirSync(join(allowed, 'Invoices'))
  writeFileSync(join(allowed, 'Invoices', 'Invoice March.pdf'), 'pdf')
  // A folder with a dot in its name is searched; a package (an .app) is not.
  mkdirSync(join(allowed, '2026.10'))
  writeFileSync(join(allowed, '2026.10', 'invoice april.pdf'), 'pdf')
  mkdirSync(join(allowed, 'Tool.app'))
  writeFileSync(join(allowed, 'Tool.app', 'invoice inside.pdf'), 'pdf')
  writeFileSync(join(allowed, '.secret invoice.pdf'), 'hidden')
  writeFileSync(join(outside, 'invoice key.pdf'), 'outside')
  const linked = fileLink(join(outside, 'invoice key.pdf'), join(allowed, 'invoice link.pdf'))
  // A link to a folder elsewhere (a junction on Windows, which needs no privilege) is not entered.
  mkdirSync(join(outside, 'Elsewhere'))
  writeFileSync(join(outside, 'Elsewhere', 'invoice far.pdf'), 'outside')
  symlinkSync(join(outside, 'Elsewhere'), join(allowed, 'Elsewhere'), 'junction')
  const settings: AiFiles = { enabled: true, folders: [allowed] }
  const { files } = await findFiles(settings, 'invoice', 'pdf')
  expect(files.map((file) => file.name).sort()).toEqual(['Invoice March.pdf', 'invoice april.pdf'])
  // A cancelled search stops at once, saying it is incomplete.
  const stopped = new AbortController()
  stopped.abort()
  expect(await findFiles(settings, 'invoice', 'pdf', stopped.signal)).toEqual({ files: [], complete: false })
  await expect(checkFile(settings, join(outside, 'invoice key.pdf'))).rejects.toThrow()
  if (linked) await expect(checkFile(settings, join(allowed, 'invoice link.pdf'))).rejects.toThrow()
  await expect(checkFile(settings, join(allowed, 'Elsewhere', 'invoice far.pdf'))).rejects.toThrow()
  await expect(checkFile({ ...settings, enabled: false }, files[0]!.path)).rejects.toThrow()
})

it('a folder Volplane AI searches is never a home folder, above it, a disk or hidden, on either platform', () => {
  const mac = (folder: string) => fileRoot(folder, '/Users/ana', posixPath)
  expect(mac('/Users/ana/Documents/')).toBe('/Users/ana/Documents')
  expect(mac('/Users/ana/Documents/../Desktop')).toBe('/Users/ana/Desktop')
  expect(mac('/Volumes/Archive')).toBe('/Volumes/Archive')
  for (const refused of ['/Users/ana', '/Users/ana/', '/Users/ana/Documents/..', '/Users', '/', 'Documents', '/Users/ana/.ssh', '/Users/ana/.aws/', '/Users/ana/.config/x'])
    expect(mac(refused)).toBeNull()
  const pc = (folder: string) => fileRoot(folder, 'C:\\Users\\Ana', win32)
  expect(pc('C:\\Users\\Ana\\Documents\\')).toBe('C:\\Users\\Ana\\Documents')
  expect(pc('D:\\Photos')).toBe('D:\\Photos')
  for (const refused of ['c:\\users\\ana', 'C:\\Users\\Ana\\', 'C:/Users/ana/', 'C:\\Users', 'C:\\', 'D:\\', 'C:\\Users\\Ana\\.ssh', 'c:\\users\\ana\\.ssh\\keys'])
    expect(pc(refused)).toBeNull()
})

it('the window turns finding files on or off, removes folders and restores the defaults, but adds a folder only through main', () => {
  const values = new Map<string, unknown>()
  const repo = {
    setting: (key: string, parse: (value: unknown) => unknown, fallback: unknown) => (values.has(key) ? parse(values.get(key)) : fallback),
    saveSetting: (key: string, value: unknown) => values.set(key, value)
  } as unknown as MailRepository
  const chosen = temp()
  const [desktop, documents, downloads] = defaultFolders()
  // A folder named by the window is dropped; only main's dialog adds one.
  expect(saveFileSettings(repo, { enabled: true, folders: [...defaultFolders(), chosen, join(homedir(), '.ssh')] })).toEqual({
    enabled: true,
    folders: defaultFolders()
  })
  expect(addFileFolder(repo, join(homedir(), '.ssh'))).toBeNull()
  expect(addFileFolder(repo, homedir())).toBeNull()
  expect(addFileFolder(repo, chosen)?.folders).toEqual([...defaultFolders(), chosen])
  // Removing and turning off keep to what is stored; a stored folder sent back comes back once.
  expect(saveFileSettings(repo, { enabled: false, folders: [chosen, `${chosen}${sep}`, desktop!] })).toEqual({
    enabled: false,
    folders: [chosen, desktop]
  })
  // The defaults can always be restored; the folder removed meanwhile can't be named again.
  expect(saveFileSettings(repo, { enabled: true, folders: [documents!, downloads!, desktop!] }).folders).toEqual([documents, downloads, desktop])
  expect(saveFileSettings(repo, { enabled: true, folders: [chosen] }).folders).toEqual([])
  // A hidden folder an earlier version stored is never searched.
  values.set('ai-files', { enabled: true, folders: [join(homedir(), '.aws'), chosen] })
  expect(fileSettings(repo).folders).toEqual([chosen])
})

it('an approved file is attached only as the card showed it', async () => {
  const allowed = temp()
  const path = join(allowed, 'report.txt')
  writeFileSync(path, 'first')
  const settings: AiFiles = { enabled: true, folders: [allowed] }
  const shown = await checkFile(settings, path)
  expect((await readApproved(settings, shown)).toString()).toBe('first')
  writeFileSync(path, 'changed!')
  utimesSync(path, new Date(), new Date(Date.now() + 5000))
  await expect(readApproved(settings, shown)).rejects.toThrow(/changed/)
})

it('an approved file swapped for a link to a same-sized file elsewhere is not read', async () => {
  const allowed = temp(),
    outside = temp()
  const path = join(allowed, 'notes.txt'),
    secret = join(outside, 'secret.txt')
  writeFileSync(path, 'notes')
  writeFileSync(secret, 'keys!')
  const settings: AiFiles = { enabled: true, folders: [allowed] }
  const shown = await checkFile(settings, path)
  const when = new Date(shown.modified)
  utimesSync(secret, when, when)
  rmSync(path)
  if (!fileLink(secret, path)) return
  await expect(readApproved(settings, shown)).rejects.toThrow()
})

// A settings store and a cache of inbox conversations, as the repository gives them.
function repoWith(threads: Thread[]) {
  const settings = new Map<string, unknown>()
  return {
    setting: <T>(key: string, parse: (value: unknown) => T, fallback: T) => (settings.has(key) ? parse(settings.get(key)) : fallback),
    saveSetting: (key: string, value: unknown) => void settings.set(key, value),
    cachedThreads: () => threads,
    recentThreads: () => threads,
    threadIds: () => new Set((() => threads)().map((thread: { id: string }) => thread.id))
  } as unknown as MailRepository
}
const mail = (id: string, from: string, labels: string[], date: number): Message => ({
  id,
  threadId: `t-${id}`,
  from,
  to: 'Owner <owner@example.invalid>',
  subject: id,
  date,
  labels,
  text: 'Can we meet?',
  html: '',
  attachments: []
})

it('drafting looks only at new personal mail and never at blocked, bulk, Noise or automated senders', () => {
  const now = Date.now()
  const threads = [
    mail('person', 'Ali <ali@example.invalid>', ['INBOX'], now - 1000),
    mail('blocked', 'Spam Co <sales@blocked.example>', ['INBOX'], now - 1000),
    mail('promo', 'Shop <shop@store.example>', ['INBOX', 'CATEGORY_PROMOTIONS'], now - 1000),
    mail('allowed', 'Deals <deals@friend.example>', ['INBOX', 'CATEGORY_PROMOTIONS'], now - 1000),
    mail('robot', 'No Reply <no-reply@service.example>', ['INBOX'], now - 1000),
    mail('noise', 'Pitch <pitch@vendor.example>', ['INBOX'], now - 1000),
    mail('mine', 'Owner <owner@example.invalid>', ['INBOX', 'SENT'], now - 1000),
    // Gmail found the From forged, even for a sender on the allow list.
    { ...mail('forged', 'Deals <deals@friend.example>', ['INBOX'], now - 1000), dmarc: 'fail' as const },
    // Arrived before drafting was turned on.
    mail('before', 'Cem <cem@example.invalid>', ['INBOX'], now - 120_000)
  ].map((message) => ({ id: message.threadId, messages: [message] }))
  const repo = repoWith(threads)
  expect(candidates(repo, 'a', new Set(['owner@example.invalid']), () => false).fresh).toEqual([])
  saveDraftingSettings(repo, 'a', { enabled: true, allow: ['@friend.example'], block: ['@blocked.example'] }, now - 60_000)
  const { fresh, skipped } = candidates(repo, 'a', new Set(['owner@example.invalid']), (thread) => thread.id === 't-noise', now)
  expect(fresh.map((value) => value.message.id).sort()).toEqual(['allowed', 'person'])
  expect(Object.fromEntries(skipped.map((value) => [value.messageId, value.reason]))).toEqual({
    blocked: 'Blocked sender',
    forged: 'Failed sender check',
    promo: 'Bulk mail',
    robot: 'Automated sender',
    noise: 'Noise'
  })
})

it('a drafted reply takes the user’s mail to the sender along only when it goes back to that sender', () => {
  const account = { id: 'a', email: 'owner@example.invalid' } as Parameters<typeof repliesToSender>[1]
  const candidate = (replyTo?: string) => {
    const message = { ...mail('m', 'Alice <alice@partner.example>', ['INBOX'], 0), ...(replyTo ? { replyTo } : {}) }
    return { thread: { id: message.threadId, messages: [message] }, message, sender: 'alice@partner.example', allowed: false }
  }
  expect(repliesToSender(candidate(), account)).toBe(true)
  expect(repliesToSender(candidate('ALICE <Alice@Partner.example>'), account)).toBe(true)
  // A Reply-To elsewhere, or to more than the sender, would carry it to someone else.
  expect(repliesToSender(candidate('Alice <alice@partner-mail.example>'), account)).toBe(false)
  expect(repliesToSender(candidate('alice@partner.example, bob@elsewhere.example'), account)).toBe(false)
})

it('a drafting answer that is not the JSON asked for, or wants no reply, makes no draft', () => {
  expect(parseAnswer('Sure! Here is a reply.')).toBeNull()
  expect(parseAnswer('{"reply": true, "body": "  "}')?.reply).toBe(false)
  const answer = parseAnswer('```json\n{"reply": true, "why": "asks to meet", "body": "Friday works.", "next": ["Send", "Email x@y.example"]}\n```')
  expect(answer).toMatchObject({ reply: true, body: 'Friday works.', next: ['Send'] })
})

// The tool context a coding task is proposed in: one account, the agents and projects allowed.
function codingContext(projects: { path: string; name: string; agents: ('claude' | 'codex')[] }[]) {
  const thread: Thread = { id: 't1', messages: [mail('bug', 'Ali <ali@example.invalid>', ['INBOX'], 1)].map((m) => ({ ...m, threadId: 't1' })) }
  const repo = { thread: (_a: string, id: string) => (id === 't1' ? thread : null) } as unknown as MailRepository
  const settings = { ...defaultAgentSettings(), projects }
  settings.agents.claude.enabled = true
  const scope: ToolScope = {
    account: { id: 'a', email: 'owner@example.invalid', name: 'Owner' },
    sender: { id: 'a', email: 'owner@example.invalid', name: 'Owner' },
    authorization: { provider: 'openrouter', accountIds: ['a'], configurationRevision: 0, accountRevisions: [{ accountId: 'a', revision: 0 }] },
    zone: 'UTC',
    now: 0,
    signal: new AbortController().signal,
    open: null,
    words: '',
    known: { ...knownIds(), threads: new Set(['t1']) },
    pages: new Map(),
    admit: () => true,
    track: () => true,
    agents: { ready: ['claude'], settings, tasks: [] }
  }
  return { repo, mail: {} as AiMail, scope }
}
const call = (args: Record<string, unknown>) => ({ id: 'c', name: 'start_coding_task', arguments: JSON.stringify(args) })

it('a coding task is proposed only for a project and agent the user allowed, and only as a card', async () => {
  const context = codingContext([
    { path: '/work/app', name: 'App', agents: ['claude'] },
    { path: '/work/site', name: 'Site', agents: ['codex'] }
  ])
  const made = await runTool(context, call({ project: 'App', task: 'Fix the login crash.', thread_id: 't1' }))
  expect(made.proposal).toMatchObject({ kind: 'agent', agent: 'claude', project: { path: '/work/app' }, threadId: 't1', access: 'workspace' })
  expect(JSON.parse(made.content).status).toBe('proposed')
  // A folder the user never allowed, or one where only Codex may work, is refused.
  expect((await runTool(context, call({ project: '/etc', task: 'x' }))).proposal).toBeUndefined()
  expect((await runTool(context, call({ project: 'Site', task: 'x' }))).proposal).toBeUndefined()
  // Two allowed projects with one name: only a path chooses between them.
  const twins = codingContext([
    { path: '/work/a/app', name: 'app', agents: ['claude'] },
    { path: '/work/b/app', name: 'app', agents: ['claude'] }
  ])
  expect((await runTool(twins, call({ project: 'app', task: 'x' }))).proposal).toBeUndefined()
  expect((await runTool(twins, call({ project: '/work/b/app', task: 'x' }))).proposal).toMatchObject({ project: { path: '/work/b/app' } })
  // Without a project it runs in a folder of its own, unless the user picks one on the card.
  expect((await runTool(context, call({ task: 'Fix it.' }))).proposal).toMatchObject({ project: null, newProject: null })
  // A task that ran in a folder of its own continues there while the folder is kept, never once it is gone.
  const run = { agent: 'claude' as const, cwd: '/data/agent-tasks/x', state: 'completed' as const, startedAt: 1, endedAt: 2, sessionId: 's-1', summary: '', activity: [], error: null, cost: null }
  const own = (id: string, removed: boolean) => ({ run: { ...run, id }, project: '', task: 'Check the PDF.', accountId: 'a', chat: null, turn: null, proposal: null,
    workspace: { id: '6f0c1a7e-2b3d-4c5e-8f9a-0b1c2d3e4f5a', own: true, removed } })
  const earlier = { ...context, scope: { ...context.scope, agents: { ...context.scope.agents!, tasks: [own('kept', false), own('gone', true)] } } }
  expect((await runTool(earlier, call({ task: 'Now page 2.', continue_task: 'kept', project: 'App' }))).proposal).toMatchObject({
    project: null, newProject: null, resume: { run: 'kept', sessionId: 's-1' }
  })
  expect((await runTool(earlier, call({ task: 'Now page 2.', continue_task: 'gone' }))).ok).toBe(false)
  const listed = JSON.parse((await runTool(earlier, { id: 'l', name: 'list_projects', arguments: '{}' })).content.split('\n')[2]!) as { tasks: { id: string; can_continue: boolean }[] }
  expect(listed.tasks.map((task) => [task.id, task.can_continue])).toEqual([['kept', true], ['gone', false]])
  // Turned off, there is no coding tool at all.
  const off = { ...context, scope: { ...context.scope, agents: { ...context.scope.agents!, ready: [] } } }
  expect((await runTool(off, call({ project: 'App', task: 'x' }))).ok).toBe(false)
})

it('a message card attaches only files find_files showed in this chat', async () => {
  const allowed = temp()
  const path = join(allowed, 'deck.pdf')
  writeFileSync(path, 'deck')
  const context = codingContext([])
  const repo = {
    ...context.repo,
    addressInHeaders: () => ({ found: true, name: '' }),
    workflow: () => {
      throw new Error('no workflow')
    }
  } as unknown as MailRepository
  const scope: ToolScope = { ...context.scope, files: () => ({ enabled: true, folders: [allowed] }), known: knownIds() }
  const draft = (attach: string[]) =>
    runTool({ repo, mail: context.mail, scope }, {
      id: 'd',
      name: 'draft_new',
      arguments: JSON.stringify({ to: ['ali@example.invalid'], subject: 'Deck', body: 'Attached.', attach })
    })
  expect((await draft([path])).proposal).toBeUndefined()
  const found = await runTool({ repo, mail: context.mail, scope }, { id: 'f', name: 'find_files', arguments: JSON.stringify({ query: 'deck' }) })
  expect(found.ok).toBe(true)
  for (const value of found.ids?.files ?? []) scope.known.files.add(value)
  const made = await draft([path])
  expect(made.proposal).toMatchObject({ kind: 'message', files: [{ path, name: 'deck.pdf', size: 4 }] })
})

it('a file that fails to attach discards only the draft as approval made it, never one edited since', async () => {
  const allowed = temp()
  const path = join(allowed, 'deck.pdf')
  writeFileSync(path, 'deck')
  const settings: AiFiles = { enabled: true, folders: [allowed] }
  const file = await checkFile(settings, path)
  const fields = { from: 'owner@example.invalid', to: '', cc: '', bcc: '', subject: '', html: '', text: '', format: 'plain' as const, attachments: [] }
  const base = { id: 'd1', revision: 1, version: 0, fields }
  let revision = 1
  const discarded = vi.fn(async () => base)
  const mail = {
    createDraft: async () => base,
    saveDraft: (input: { fields: typeof fields }) => ({ ...base, revision: 2, fields: { ...input.fields } }),
    // Edited in another window while the file was read: the attach meets a newer revision.
    addDraftFiles: () => {
      revision = 3
      throw new Error('The draft changed.')
    },
    draft: () => ({ ...base, revision }),
    discardDraft: discarded
  } as unknown as AiMail
  const proposal = {
    kind: 'message', intent: 'draft', mode: 'new', threadId: null, messageId: null, from: 'owner@example.invalid',
    to: [{ address: 'ali@example.invalid', name: '', new: false }], cc: [], bcc: [], subject: 'Deck', body: 'Attached.',
    signature: '', quoted: '', attachments: [], files: [file], draft: null, dueAt: null, zone: null
  } as AiMessageProposal
  await expect(makeDraft(mail, { id: 'a', email: 'owner@example.invalid' }, proposal, () => {}, () => settings)).rejects.toThrow()
  expect(discarded).not.toHaveBeenCalled()
})

it('file access turned off while approved files are read attaches nothing', async () => {
  const allowed = temp()
  const path = join(allowed, 'deck.pdf')
  writeFileSync(path, 'deck')
  const on: AiFiles = { enabled: true, folders: [allowed] }
  const file = await checkFile(on, path)
  const fields = { from: 'owner@example.invalid', to: '', cc: '', bcc: '', subject: '', html: '', text: '', format: 'plain' as const, attachments: [] }
  const base = { id: 'd1', revision: 1, version: 0, fields }
  const attach = vi.fn()
  const mail = {
    createDraft: async () => base,
    saveDraft: (input: { fields: typeof fields }) => ({ ...base, revision: 2, fields: { ...input.fields } }),
    addDraftFiles: attach,
    draft: () => ({ ...base, revision: 2 }),
    discardDraft: async () => base
  } as unknown as AiMail
  const proposal = {
    kind: 'message', intent: 'draft', mode: 'new', threadId: null, messageId: null, from: 'owner@example.invalid',
    to: [{ address: 'ali@example.invalid', name: '', new: false }], cc: [], bcc: [], subject: 'Deck', body: 'Attached.',
    signature: '', quoted: '', attachments: [], files: [file], draft: null, dueAt: null, zone: null
  } as AiMessageProposal
  let reads = 0
  // On while the files are read, off by the time they would join the draft.
  const settings = () => (reads++ === 0 ? on : { ...on, enabled: false })
  await expect(makeDraft(mail, { id: 'a', email: 'owner@example.invalid' }, proposal, () => {}, settings)).rejects.toThrow()
  expect(attach).not.toHaveBeenCalled()
})
