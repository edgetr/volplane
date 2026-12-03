import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import type { MailRepository } from '../../data/repository'
import { AppError } from '../errors'
import { detectAgents, shellEnv } from './detect'
import { createProject, folderPath, importToCodex, listProjects, networkPath } from './projects'
import { isPackage } from '../ai/files'
import { AgentRunError, AgentRunner } from './runner'
import { endGroup, processStart, type ProcessIdentity } from './orphans'
import { ATTACHMENTS, WORKSPACE, Workspaces, removeTree } from './workspace'
import {
  AGENT_FILES,
  AGENT_NAMES,
  AgentSettingsSchema,
  AgentTaskSchema,
  defaultAgentSettings,
  type AgentAccess,
  type AgentInstall,
  type AgentProject,
  type AgentSettings,
  type AgentTask,
  type AgentsView,
  type CodingAgent
} from './types'
import { thisDevice } from '../../shared/platform'
import { ticker } from '../ticker'

// The owner of coding-agent tasks: which agents and projects the user turned on (an app setting),
// the tasks started from Volplane AI cards and what became of them (the newest 50, also after a
// restart), and the runner that starts the user's own Claude Code or Codex in a project folder.
// A task starts only from a card the user approved; this owner never starts one by itself.

const SETTINGS = 'coding-agents'
const TASKS = 'coding-agent-tasks'
const KEEP = 50
const DETECT_AGE = 10 * 60_000
const DISCOVER_AGE = 60_000
const Tasks = z.array(AgentTaskSchema).max(KEEP)
// Process groups of tasks not yet confirmed gone, kept apart from the task list: a task ends
// before its group is stopped, and a crash in between must still find the group.
const GROUPS = 'coding-agent-groups'
const Groups = z
  .array(z.object({ pid: z.number().int().positive(), started: z.string().min(1).max(100), seen: z.number().int().nonnegative().optional() }).strict())
  .max(200)
// How often a running task's group is marked alive (`seen`, see orphans.ts).
const HEARTBEAT = 60_000

// An attachment a task takes along: read (from the cache, else Gmail) only when it is written.
export type AgentFile = { name: string; size: number; read: () => Promise<Buffer> }
export type AgentStartInput = {
  id: string
  agent: CodingAgent
  // The access the user saw on the card; a different setting now refuses the task.
  access: AgentAccess
  // Rechecks what authorized the task (the card, the AI configuration) right before the agent starts.
  check: () => void
  // The project folder; null runs the task in a folder of its own.
  path: string | null
  task: string
  // What the agent is sent: the task with its context, told where its attachments were written.
  prompt: (files: { path: string; name: string; size: number }[]) => string
  files?: AgentFile[]
  resume?: string
  // The task this one continues: a task with no project carries on in its folder.
  continues?: string
  accountId: string | null
  chat: string | null
  turn: string | null
  proposal: string | null
}

export class CodingAgents {
  private runner: AgentRunner
  private installs: Record<CodingAgent, AgentInstall | null> | null = null
  private detectedAt = 0
  private detecting: Promise<void> | null = null
  private discovered: AgentProject[] = []
  private discoveredAt = 0
  private env: NodeJS.ProcessEnv | null = null
  // Set when Volplane quits: a task still being prepared never starts after that.
  private stopping = false
  // Volplane's own task folders (`<userData>/agent-tasks`); without them a task needs a project.
  private workspaces: Workspaces | null
  // Folders a task is being prepared in or runs in, by how many: cleanup leaves them alone until
  // the run's processes are gone.
  private held = new Map<string, number>()
  private holders = new Map<number, string>()
  // Removes the hourly cleanup from the app's clock (ticker.ts).
  private sweep: (() => void) | null = null
  // Groups this session recorded and the runner hasn't reaped, and the heartbeat that marks them
  // alive while any is.
  private live = new Set<number>()
  private heartbeat: (() => void) | null = null
  private cap: number
  private home: string | undefined
  // Folders the user picked in main's own folder dialogs this session.
  private chosen = new Set<string>()

  constructor(
    private repo: MailRepository,
    // A task changed (started, made progress, ended): the windows show it.
    private changed: (view: AgentsView) => void,
    // A task ended: Volplane AI's card records it and the user is told.
    private ended: (task: AgentTask) => void,
    // `tasksCap`: the most all task folders may hold together (`WORKSPACE.cap` unless given);
    // `home`: where the agents keep their records (the user's home unless given).
    options: { tasksFolder?: string; tasksCap?: number; home?: string } = {}
  ) {
    this.home = options.home
    this.workspaces = options.tasksFolder ? new Workspaces(options.tasksFolder) : null
    this.cap = options.tasksCap ?? WORKSPACE.cap
    this.runner = new AgentRunner({
      binary: (agent) => this.installs?.[agent]?.path ?? null,
      env: () => this.env ?? { ...process.env },
      reaped: (pid) => {
        this.reaped.add(pid)
        this.live.delete(pid)
        if (!this.live.size) this.stopHeartbeat()
        this.forgetGroup(pid)
        const folder = this.holders.get(pid)
        this.holders.delete(pid)
        if (folder) this.release(folder)
        void this.clean()
      }
    })
    // A task cannot outlive the app: one still running when Volplane last quit is over, and what
    // it left running (after a crash) is ended before any new task may start.
    const tasks = this.tasks()
    const left = tasks.filter((task) => task.run.state === 'running')
    if (left.length)
      this.saveTasks(
        tasks.map((task) =>
          task.run.state === 'running'
            ? { ...task, run: { ...task.run, state: 'failed', endedAt: Date.now(), error: 'Volplane quit while this task ran.' } }
            : task
        )
      )
    // Every group not confirmed gone is ended, and forgotten only once it is.
    this.leftovers = this.groups()
    this.recovering = this.recover()
    // Task folders are cleaned up at start, after a task ends, and at most hourly in between.
    if (this.workspaces) {
      void this.clean()
      this.sweep = ticker.every(60 * 60_000, () => void this.clean())
    }
  }
  // Groups from before this start not yet confirmed gone, and whether all of them now are.
  private leftovers: ProcessIdentity[]
  private recovering: Promise<boolean>
  private async recover() {
    const left = await Promise.all(
      this.leftovers.map(async (group) => {
        const gone = await endGroup(group).catch(() => false)
        if (gone) this.forgetGroup(group.pid, group.started)
        return gone ? null : group
      })
    )
    this.leftovers = left.filter((group) => group !== null)
    return !this.leftovers.length
  }
  // Groups the runner confirmed gone in this session, which a late identity must not re-record.
  private reaped = new Set<number>()
  private groups() {
    return this.repo.setting(GROUPS, (value) => Groups.parse(value), [])
  }
  // Marks this session's groups alive, so recovery after a crash can tell them from a group that
  // reused a leader's ID later.
  private beat() {
    const groups = this.groups()
    if (!groups.some((group) => this.live.has(group.pid))) return
    const now = Date.now()
    this.repo.saveSetting(GROUPS, Groups.parse(groups.map((group) => (this.live.has(group.pid) ? { ...group, seen: now } : group))))
  }
  private stopHeartbeat() {
    this.heartbeat?.()
    this.heartbeat = null
  }
  private forgetGroup(pid: number, started?: string) {
    const groups = this.groups()
    const next = groups.filter((group) => group.pid !== pid || (started !== undefined && group.started !== started))
    if (next.length !== groups.length) this.repo.saveSetting(GROUPS, next)
  }

  settings(): AgentSettings {
    return this.repo.setting(SETTINGS, (value) => AgentSettingsSchema.parse(value), defaultAgentSettings())
  }
  tasks(): AgentTask[] {
    return this.repo.setting(TASKS, (value) => Tasks.parse(value), [])
  }
  task(id: string) {
    return this.tasks().find((task) => task.run.id === id) ?? null
  }
  private saveTasks(tasks: AgentTask[]) {
    this.repo.saveSetting(TASKS, Tasks.parse(tasks.slice(0, KEEP)))
  }
  private putTask(task: AgentTask) {
    this.saveTasks([task, ...this.tasks().filter((value) => value.run.id !== task.run.id)])
  }

  private async detect(force = false) {
    if (!force && this.installs && Date.now() - this.detectedAt < DETECT_AGE) return
    this.detecting ??= (async () => {
      try {
        this.env ??= await shellEnv()
        this.installs = await detectAgents({ env: this.env })
        this.detectedAt = Date.now()
      } finally {
        this.detecting = null
      }
    })()
    await this.detecting
  }
  private async discover(force = false) {
    if (!force && Date.now() - this.discoveredAt < DISCOVER_AGE) return
    // The agents record the folders Volplane's own tasks ran in; those are no projects.
    this.discovered = (await listProjects(this.home).catch(() => [])).filter((project) => !this.inTasks(project.path))
    this.discoveredAt = Date.now()
  }
  async view(refresh = false): Promise<AgentsView> {
    await Promise.all([this.detect(refresh), this.discover(refresh)])
    return this.snapshot()
  }
  // What the windows show, from what is known now, without reading the disk.
  snapshot(): AgentsView {
    return {
      installs: this.installs ?? { claude: null, codex: null },
      settings: this.settings(),
      discovered: this.discovered,
      tasks: this.tasks()
    }
  }
  private publish() {
    this.changed(this.snapshot())
  }

  // Agents Volplane AI may use now: turned on and installed.
  async ready(): Promise<CodingAgent[]> {
    const settings = this.settings()
    if (!settings.agents.claude.enabled && !settings.agents.codex.enabled) return []
    await this.detect()
    return (['claude', 'codex'] as const).filter((agent) => settings.agents[agent].enabled && !!this.installs?.[agent])
  }
  // The projects an agent may work in.
  projects(agent?: CodingAgent) {
    return this.settings().projects.filter((project) => !agent || project.agents.includes(agent))
  }

  // A project main knows itself: saved, or listed by the agents' own records.
  private knownProject(path: string, settings = this.settings()) {
    const value = folderPath(path)
    return settings.projects.some((project) => project.path === value) || this.discovered.some((project) => project.path === value)
  }
  // A folder main knows itself: a known project, the projects folder, or one the user picked in
  // main's folder dialog. A window names no other.
  private known(path: string, settings: AgentSettings) {
    const value = folderPath(path)
    return this.knownProject(value, settings) || settings.projectsFolder === value || this.chosen.has(value)
  }
  // The window turns agents, their access and projects on or off, renames and removes projects; a
  // path main doesn't know is dropped, so a new folder comes only from main's own dialogs.
  async save(value: AgentSettings) {
    await this.discover()
    const current = this.settings()
    const projects: AgentSettings['projects'] = []
    for (const project of value.projects) {
      if (!this.known(project.path, current)) continue
      // A network folder an earlier build saved is let go rather than failing every change.
      if (networkPath(project.path)) continue
      const path = await folder(project.path)
      if (!projects.some((existing) => existing.path === path))
        projects.push({ path, name: project.name.trim() || basename(path), agents: [...new Set(project.agents)] })
    }
    const named = value.projectsFolder === null || this.known(value.projectsFolder, current) ? value.projectsFolder : current.projectsFolder
    const projectsFolder = named === null || networkPath(named) ? null : await folder(named)
    const settings = AgentSettingsSchema.parse({ ...value, projects, projectsFolder })
    this.repo.saveSetting(SETTINGS, settings)
    this.publish()
    return this.view()
  }
  // A folder the user chose becomes a project for every agent that is on.
  async addProject(path: string) {
    const settings = this.settings()
    const real = await folder(path)
    this.chosen.add(real)
    if (settings.projects.some((project) => project.path === real)) return this.view()
    const agents = (['claude', 'codex'] as const).filter((agent) => settings.agents[agent].enabled)
    return this.save({ ...settings, projects: [...settings.projects, { path: real, name: basename(real), agents: agents.length ? agents : ['claude', 'codex'] }] })
  }
  // Lets an agent work in a saved or discovered project: Codex records the folder as trusted in its
  // own configuration; Claude Code records a folder on its first run there.
  async importProject(agent: CodingAgent, path: string) {
    await this.discover()
    if (!this.knownProject(path)) throw new AppError('invalid', 'That project is not in Volplane.')
    const real = await folder(path)
    if (agent === 'codex') await importToCodex(real, this.home)
    const settings = this.settings()
    const existing = settings.projects.find((project) => project.path === real)
    const projects = existing
      ? settings.projects.map((project) =>
          project.path === real ? { ...project, agents: [...new Set([...project.agents, agent])] } : project
        )
      : [...settings.projects, { path: real, name: basename(real), agents: [agent] }]
    await this.save({ ...settings, projects })
    // Codex's records changed: read them again.
    this.discoveredAt = 0
    return this.view()
  }
  async setProjectsFolder(path: string) {
    const real = await folder(path)
    this.chosen.add(real)
    return this.save({ ...this.settings(), projectsFolder: real })
  }

  // Starts a task the user approved: in a project, in a new project made in the projects folder,
  // or with no project in a folder of its own. The mail's attachments are written into the task's
  // folder first, one at a time, so no more than one is held in memory.
  async start(input: AgentStartInput & { newProject?: string }): Promise<AgentTask> {
    // What a task left running before Volplane last quit could still change a project: no task
    // starts until it is confirmed gone.
    if (!(await this.recovering) && !(await (this.recovering = this.recover())))
      throw new AppError('busy', 'Volplane could not confirm that tasks from before it last quit have stopped. Try again.')
    await this.detect()
    // The agent's switch and access, as they are now.
    const allowed = () => {
      if (this.stopping) throw new AppError('cancelled', 'Volplane is quitting.')
      const settings = this.settings()
      if (!settings.agents[input.agent].enabled) throw new AppError('invalid', `${AGENT_NAMES[input.agent]} is turned off in Settings.`)
      if (settings.agents[input.agent].access !== input.access)
        throw new AppError('invalid', 'The access for this agent changed in Settings. Review the card again.')
      if (!this.installs?.[input.agent]) throw new AppError('invalid', `${AGENT_NAMES[input.agent]} is not installed on ${thisDevice()}.`)
      input.check()
      return settings
    }
    const files = input.files ?? []
    if (
      files.length > AGENT_FILES.count ||
      files.some((file) => file.size > AGENT_FILES.bytes) ||
      files.reduce((total, file) => total + file.size, 0) > AGENT_FILES.total
    )
      throw new AppError('invalid', `A task takes at most ${AGENT_FILES.count} attachments, 25 MB each and 100 MB in all.`)
    const earlier = input.continues ? this.task(input.continues) : null
    let path = input.path
    if (input.newProject) {
      const folder = allowed().projectsFolder
      if (!folder) throw new AppError('invalid', 'Choose a folder for new projects in Settings → Coding agents.')
      try {
        path = await createProject(folder, input.newProject, this.env ?? undefined)
      } catch (error) {
        throw new AppError('invalid', `The project could not be created: ${(error as Error).message}.`)
      }
      // Added in one synchronous step to the settings as they are now, so a switch or access
      // change made meanwhile stays.
      const fresh = this.settings()
      this.repo.saveSetting(
        SETTINGS,
        AgentSettingsSchema.parse({ ...fresh, projects: [...fresh.projects, { path, name: basename(path), agents: [input.agent] }] })
      )
      this.publish()
    }
    allowed()
    if (path !== null && networkPath(path)) throw new AppError('invalid', `Choose a project on ${thisDevice()}.`)
    if (path !== null && !this.projects(input.agent).some((project) => project.path === path))
      throw new AppError('invalid', `${AGENT_NAMES[input.agent]} is not allowed in that project. Choose it in Settings → Coding agents.`)
    // A task with no project, and the attachments of a task in a project, go into Volplane's own
    // folder for it. A follow-up carries on in its task's folder while that is there.
    const previous = earlier?.workspace
    const kept =
      previous && !previous.removed && previous.own === (path === null) && (path === null || earlier!.run.cwd === path) ? previous.id : null
    // A session lives in the folder it ran in: one with no project resumes only there.
    const gone = new AppError('invalid', 'The folder of that task was cleaned up. Start a new task.')
    if (path === null && input.continues && !kept) throw gone
    const workspace = path === null || files.length || kept ? { id: kept ?? randomUUID(), own: path === null } : null
    const workspaces = this.workspaces
    if (workspace && !workspaces) throw new AppError('invalid', 'Choose a project for this task.')
    const project = path === null ? '' : (this.projects().find((value) => value.path === path)?.name ?? basename(path))
    let task: AgentTask
    // The run's process group, once it has one: its folder is held until the group is gone.
    let holder: number | undefined
    const update = (run: AgentTask['run']) => {
      task = { ...task, run }
      if (run.state !== 'running' && workspace && holder === undefined) this.release(workspace.id)
      // A task of a removed account is not kept again as it ends.
      if (this.forgotten.has(input.id)) return
      this.putTask(task)
      this.publish()
      if (run.state !== 'running') this.ended(task)
    }
    const written: { path: string; name: string; size: number }[] = []
    if (workspace) this.hold(workspace.id)
    try {
      let folder: string | null = null
      if (workspace) {
        // A cleanup pass already under way finishes first; later ones leave the folder alone.
        await this.cleaning
        if (workspace.own && kept && !(await workspaces!.exists(kept))) throw gone
        folder = await workspaces!.make(workspace.id, !workspace.own)
        for (const file of files) {
          allowed()
          const bytes = await file.read()
          if (bytes.length !== file.size) throw new AppError('invalid', `${file.name} changed. Ask again for a new card.`)
          written.push({ path: await workspaces!.addFile(workspace.id, file.name, bytes), name: file.name, size: file.size })
        }
      }
      const settings = allowed()
      const run = this.runner.start(
        {
          id: input.id,
          agent: input.agent,
          cwd: workspace?.own ? folder! : path!,
          prompt: input.prompt(written),
          access: settings.agents[input.agent].access,
          ...(input.resume ? { resume: input.resume } : {}),
          ...(workspace && !workspace.own ? { readDirs: [join(folder!, ATTACHMENTS)] } : {})
        },
        update
      )
      task = {
        run,
        project,
        task: input.task,
        accountId: input.accountId,
        chat: input.chat,
        turn: input.turn,
        proposal: input.proposal,
        ...(workspace ? { workspace: { ...workspace, removed: false } } : {}),
        ...(written.length ? { files: written.map(({ name, size }) => ({ name: name.slice(0, 255), size })) } : {})
      }
    } catch (error) {
      if (workspace) {
        this.release(workspace.id)
        // What this start alone made goes with it: its folder, or the files it added to a kept one.
        if (!kept) await workspaces!.remove(workspace.id).catch(() => {})
        else for (const file of written) await removeTree(file.path).catch(() => {})
      }
      if (error instanceof AppError) throw error
      if (error instanceof AgentRunError) throw new AppError(error.code === 'busy' ? 'busy' : 'invalid', `${error.message}.`)
      throw new AppError('invalid', 'The task’s folder could not be prepared. Try again.')
    }
    this.putTask(task)
    this.publish()
    // Recorded so a crash cannot leave this run's processes behind unnoticed; forgotten when the
    // runner has stopped them.
    const pid = this.runner.pid(task.run.id)
    // A process ID an earlier run used may be this run's now.
    if (pid) this.reaped.delete(pid)
    if (pid && workspace) {
      holder = pid
      this.holders.set(pid, workspace.id)
    }
    if (pid)
      void processStart(pid).then((started) => {
        if (!started || this.reaped.has(pid)) return
        this.repo.saveSetting(
          GROUPS,
          Groups.parse([...this.groups().filter((group) => group.pid !== pid), { pid, started, seen: Date.now() }].slice(-200))
        )
        this.live.add(pid)
        if (!this.stopping) this.heartbeat ??= ticker.every(HEARTBEAT, () => this.beat())
      })
    return task
  }
  private hold(id: string) {
    this.held.set(id, (this.held.get(id) ?? 0) + 1)
  }
  private release(id: string) {
    const count = (this.held.get(id) ?? 0) - 1
    if (count > 0) this.held.set(id, count)
    else this.held.delete(id)
  }
  // Whether a path lies inside Volplane's task folders.
  private inTasks(path: string) {
    if (!this.workspaces) return false
    const from = relative(this.workspaces.root, path)
    return !!from && !from.startsWith('..') && !isAbsolute(from)
  }
  // A folder the windows may open: an allowed project, or the folder of a task with no project
  // while it is there.
  openable(path: string) {
    // Never a network or device path, nor a package (an app, a preference pane), which opening
    // would launch or install rather than show.
    if (networkPath(path) || isPackage(basename(path))) return false
    return (
      this.settings().projects.some((project) => project.path === path) ||
      (this.inTasks(path) && this.tasks().some((task) => task.workspace?.own && !task.workspace.removed && task.run.cwd === path))
    )
  }

  // Removes the task folders no task needs any more: a finished task's once a day went by without
  // a follow-up, one whose chat was deleted or whose task is no longer listed, and past the cap on
  // them all the oldest finished first. A folder a task is being prepared or runs in, or one whose
  // run's processes aren't confirmed gone, is never touched; nothing outside the task folders is.
  private cleaning: Promise<void> | null = null
  private again = false
  clean(): Promise<void> {
    if (!this.workspaces) return Promise.resolve()
    if (this.cleaning) {
      this.again = true
      return this.cleaning
    }
    this.cleaning = (async () => {
      try {
        do {
          this.again = false
          await this.cleanOnce(this.workspaces!)
        } while (this.again && !this.stopping)
      } catch {
        // Tried again after the next task or within the hour.
      } finally {
        this.cleaning = null
      }
    })()
    return this.cleaning
  }
  private async cleanOnce(workspaces: Workspaces) {
    // What a task left running before Volplane last quit may still be working in its folder.
    if (!(await this.recovering)) return
    const listed = Date.now()
    const folders = await workspaces.list()
    const now = Date.now()
    const tasks = this.tasks()
    const busy = (id: string) => this.held.has(id) || tasks.some((task) => task.workspace?.id === id && task.run.state === 'running')
    const remove: string[] = []
    const finished: { id: string; bytes: number; last: number }[] = []
    let total = 0
    for (const folder of folders) {
      total += folder.bytes
      if (busy(folder.id)) continue
      const own = tasks.filter((task) => task.workspace?.id === folder.id)
      const last = Math.max(0, ...own.map((task) => task.run.endedAt ?? task.run.startedAt))
      if (!own.length || own.every((task) => this.chatGone(task)) || now - last >= WORKSPACE.keep) {
        remove.push(folder.id)
        total -= folder.bytes
      } else finished.push({ ...folder, last })
    }
    for (const folder of finished.sort((a, b) => a.last - b.last)) {
      if (total <= this.cap) break
      remove.push(folder.id)
      total -= folder.bytes
    }
    const removed = new Set<string>()
    for (const id of remove) {
      if (this.held.has(id) || this.stopping) continue
      try {
        await workspaces.remove(id)
        removed.add(id)
      } catch {
        // Left for the next pass.
      }
    }
    // Tasks whose folder is gone (removed here, or by someone else) say so, so none continues in it.
    const present = new Set(folders.map((folder) => folder.id))
    const lost = (task: AgentTask) =>
      !!task.workspace &&
      !task.workspace.removed &&
      (removed.has(task.workspace.id) ||
        (!present.has(task.workspace.id) && task.run.startedAt < listed && task.run.state !== 'running' && !this.held.has(task.workspace.id)))
    if (this.tasks().some(lost)) {
      this.saveTasks(this.tasks().map((task) => (lost(task) ? { ...task, workspace: { ...task.workspace!, removed: true } } : task)))
      this.publish()
    }
  }
  // Whether the chat a task was started from was deleted.
  private chatGone(task: AgentTask) {
    if (!task.accountId || !task.chat) return false
    try {
      const chat = this.repo.aiChat(task.accountId, task.chat)
      return !chat || chat.deleted
    } catch {
      return false
    }
  }
  cancel(id: string) {
    this.runner.cancel(id)
    return this.view()
  }
  // Task IDs of a removed account: they stop and are not recorded again.
  private forgotten = new Set<string>()
  // An account was removed: its tasks (which hold text taken from its mail) go, a running one
  // stopped first.
  forgetAccount(accountId: string) {
    const own = this.tasks().filter((task) => task.accountId === accountId)
    if (!own.length) return
    for (const task of own) {
      if (task.run.state === 'running') {
        this.forgotten.add(task.run.id)
        this.runner.cancel(task.run.id)
      }
    }
    this.saveTasks(this.tasks().filter((task) => task.accountId !== accountId))
    this.publish()
    // Their folders, which hold that mail's attachments, go as soon as no run holds them.
    void this.clean()
  }
  stop() {
    this.stopping = true
    this.sweep?.()
    this.stopHeartbeat()
    return this.runner.stopAll()
  }
}

// An existing folder on this computer by its absolute path; a network or device path is refused
// before anything reaches for it.
async function folder(path: string) {
  if (!isAbsolute(path)) throw new AppError('invalid', 'Choose a folder.')
  const value = folderPath(path)
  if (networkPath(path) || networkPath(value)) throw new AppError('invalid', `Choose a folder on ${thisDevice()}.`)
  const info = await stat(value).catch(() => null)
  if (!info?.isDirectory()) throw new AppError('invalid', 'That folder is not available.')
  return value
}
