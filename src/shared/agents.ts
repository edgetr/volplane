import { z } from 'zod'

// The coding agents Volplane can hand a task to: the user's own Claude Code and Codex CLIs
// (src/main/agents/). Nothing runs until the user starts a task on a card.
export const CodingAgentSchema = z.enum(['claude', 'codex'])
export type CodingAgent = z.infer<typeof CodingAgentSchema>
export const AGENT_NAMES: Record<CodingAgent, string> = { claude: 'Claude Code', codex: 'Codex' }

// `workspace` lets the agent edit inside the project and run commands under its own guard
// (Claude's auto mode, Codex's workspace-write sandbox); `full` is the user's explicit opt-in to
// bypass both.
export const AgentAccessSchema = z.enum(['workspace', 'full'])
export type AgentAccess = z.infer<typeof AgentAccessSchema>

export const AgentRunStateSchema = z.enum(['running', 'completed', 'failed', 'cancelled'])

export const AGENT_LIMITS = { summary: 8000, activity: 20, activityLine: 160, error: 400, task: 8000 } as const
// The mail's attachments a task may take along: Gmail's own 25 MB a file, and 100 MB a task.
export const AGENT_FILES = { count: 20, bytes: 25_000_000, total: 100_000_000 } as const

export const AgentRunSchema = z
  .object({
    id: z.string().min(1).max(200),
    agent: CodingAgentSchema,
    cwd: z.string().min(1).max(1024),
    state: AgentRunStateSchema,
    startedAt: z.number().int(),
    endedAt: z.number().int().nullable(),
    // Claude's session_id or Codex's thread_id; passing it back as `resume` continues the session.
    sessionId: z.string().max(200).nullable(),
    // The agent's final message.
    summary: z.string().max(AGENT_LIMITS.summary),
    // Newest last, e.g. "Edited src/x.ts", "Ran npm test".
    activity: z.array(z.string().max(AGENT_LIMITS.activityLine)).max(AGENT_LIMITS.activity),
    error: z.string().max(AGENT_LIMITS.error).nullable(),
    // USD as reported by the agent; Codex reports none.
    cost: z.number().nonnegative().nullable()
  })
  .strict()
export type AgentRun = z.infer<typeof AgentRunSchema>

export const AgentProjectSchema = z
  .object({
    path: z.string().min(1).max(1024),
    name: z.string().max(255),
    agents: z.array(CodingAgentSchema).max(2),
    lastUsed: z.number().optional()
  })
  .strict()
export type AgentProject = z.infer<typeof AgentProjectSchema>

export const AgentInstallSchema = z
  .object({ agent: CodingAgentSchema, path: z.string().max(1024), version: z.string().max(200) })
  .strict()
export type AgentInstall = z.infer<typeof AgentInstallSchema>

// What the user turned on: each agent with its access, and the projects Volplane AI may work in,
// each with the agents allowed there. New projects are made in `projectsFolder`.
export const AgentSettingsSchema = z
  .object({
    agents: z
      .object({
        claude: z.object({ enabled: z.boolean(), access: AgentAccessSchema }).strict(),
        codex: z.object({ enabled: z.boolean(), access: AgentAccessSchema }).strict()
      })
      .strict(),
    projects: z
      .array(z.object({ path: z.string().min(1).max(1024), name: z.string().min(1).max(255), agents: z.array(CodingAgentSchema).max(2) }).strict())
      .max(200),
    projectsFolder: z.string().max(1024).nullable()
  })
  .strict()
export type AgentSettings = z.infer<typeof AgentSettingsSchema>
export const defaultAgentSettings = (): AgentSettings => ({
  agents: { claude: { enabled: false, access: 'workspace' }, codex: { enabled: false, access: 'workspace' } },
  projects: [],
  projectsFolder: null
})

// A task run with what started it, kept after it ends so its card and the chat can show it.
export const AgentTaskSchema = z
  .object({
    run: AgentRunSchema,
    project: z.string().max(255),
    task: z.string().max(AGENT_LIMITS.task),
    accountId: z.string().max(200).nullable(),
    chat: z.string().uuid().nullable(),
    turn: z.string().uuid().nullable(),
    proposal: z.string().max(200).nullable(),
    // Volplane's own folder for the task (src/main/agents/workspace.ts): the folder a task with
    // no project runs in (`own`), or the one holding the mail's attachments for a task in a
    // project. `removed` once cleanup deleted it.
    workspace: z.object({ id: z.string().uuid(), own: z.boolean(), removed: z.boolean() }).strict().optional(),
    // The attachments written there for this run.
    files: z.array(z.object({ name: z.string().max(255), size: z.number().int().nonnegative() }).strict()).max(AGENT_FILES.count).optional()
  })
  .strict()
export type AgentTask = z.infer<typeof AgentTaskSchema>
// Whether a later task may carry on in this one's session: it has one, and a task with no
// project still has its folder.
export const continuable = (task: AgentTask) => !!task.run.sessionId && !(task.workspace?.own && task.workspace.removed)

export const AgentsViewSchema = z
  .object({
    installs: z.object({ claude: AgentInstallSchema.nullable(), codex: AgentInstallSchema.nullable() }).strict(),
    settings: AgentSettingsSchema,
    // Projects Claude Code and Codex already know on this Mac.
    discovered: z.array(AgentProjectSchema).max(500),
    tasks: z.array(AgentTaskSchema).max(50)
  })
  .strict()
export type AgentsView = z.infer<typeof AgentsViewSchema>

const Empty = z.object({}).strict()
export const agentRequests = {
  agents: z.object({ refresh: z.boolean().optional() }).strict(),
  saveAgents: AgentSettingsSchema,
  // Adds a folder the user picks as a project; null when cancelled.
  addAgentProject: Empty,
  // Lets the other agent work in a project: for Codex it records the folder as trusted in its own
  // configuration, for Claude Code a first run records it.
  importAgentProject: z.object({ agent: CodingAgentSchema, path: z.string().min(1).max(1024) }).strict(),
  chooseProjectsFolder: Empty,
  cancelAgentTask: z.object({ id: z.string().min(1).max(200) }).strict(),
  openAgentProject: z.object({ path: z.string().min(1).max(1024) }).strict()
}
export const agentResults = {
  agents: AgentsViewSchema,
  saveAgents: AgentsViewSchema,
  addAgentProject: AgentsViewSchema,
  importAgentProject: AgentsViewSchema,
  chooseProjectsFolder: AgentsViewSchema,
  cancelAgentTask: AgentsViewSchema,
  openAgentProject: z.null()
}
