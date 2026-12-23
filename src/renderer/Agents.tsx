import { useEffect, useState } from 'react'
import {
  AGENT_NAMES,
  type AgentSettings,
  type AgentsView,
  type AgentTask,
  type CodingAgent
} from '../shared/agents'
import { BrandMark } from './brands'
import { errorMessage, Hint, tip } from './ui'
import { thisDevice } from '../shared/platform'

const AGENTS: CodingAgent[] = ['claude', 'codex']
// Suggested projects shown at once.
const SHOWN = 5
const ACCESS_NOTE = {
  workspace: { claude: 'Edits the project; Claude Code checks each command first', codex: 'Edits the project in Codex’s sandbox, without network' },
  full: { claude: 'Runs any command without permission checks', codex: 'Runs any command outside Codex’s sandbox' }
} as const
export const accessNote = (agent: CodingAgent, access: 'workspace' | 'full') => ACCESS_NOTE[access][agent]

// The coding agents as main last reported them: installs, settings, known projects and tasks.
let shared: AgentsView | null = null
const listeners = new Set<(view: AgentsView) => void>()
let subscribed = false
function publish(view: AgentsView) {
  shared = view
  for (const listener of listeners) listener(view)
}
export function useAgents(load = true) {
  const [view, setView] = useState<AgentsView | null>(shared)
  useEffect(() => {
    if (!load) return
    listeners.add(setView)
    if (!subscribed) {
      subscribed = true
      window.volplane.onAgents(publish)
    }
    if (!shared) void window.volplane.agents({}).then(publish).catch(() => {})
    return () => void listeners.delete(setView)
  }, [load])
  return { view, publish }
}
export const taskOf = (view: AgentsView | null, id: string | undefined) =>
  (id && view?.tasks.find((task) => task.run.id === id)) || null

// Settings → Coding agents: each agent on or off with its access, the projects Volplane AI may hand
// tasks to, and where new projects go.
export function CodingAgentsSettings() {
  const { view } = useAgents()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [limit, setLimit] = useState(SHOWN)
  const run = async (task: () => Promise<AgentsView>) => {
    setError(null)
    setBusy(true)
    try {
      publish(await task())
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  if (!view) return null
  const settings = view.settings
  const save = (next: AgentSettings) => run(() => window.volplane.saveAgents(next))
  const enabled = AGENTS.filter((agent) => settings.agents[agent].enabled && view.installs[agent])
  const added = new Set(settings.projects.map((project) => project.path))
  const suggested = view.discovered.filter((project) => !added.has(project.path))
  return (
    <>
      <section className="settings-section" aria-label="Coding agents">
        {AGENTS.map((agent) => {
          const install = view.installs[agent]
          const value = settings.agents[agent]
          return (
            <div key={agent} className="agent-setting">
              <label className="setting-row">
                <span>
                  <span className="brand-name">
                    <BrandMark brand={agent} size={16} />
                    {AGENT_NAMES[agent]}
                  </span>
                  {!install && <span className="setting-note">Not installed on {thisDevice()}</span>}
                </span>
                <input
                  className="switch"
                  role="switch"
                  type="checkbox"
                  checked={value.enabled && !!install}
                  disabled={busy || !install}
                  onChange={(event) =>
                    void save({ ...settings, agents: { ...settings.agents, [agent]: { ...value, enabled: event.target.checked } } })
                  }
                />
              </label>
              {value.enabled && install && (
                <label className="setting-row setting-nested">
                  <span>
                    Full access
                    <span className="setting-note">{accessNote(agent, 'full')}</span>
                  </span>
                  <input
                    className="switch"
                    role="switch"
                    type="checkbox"
                    checked={value.access === 'full'}
                    disabled={busy}
                    onChange={(event) =>
                      void save({
                        ...settings,
                        agents: { ...settings.agents, [agent]: { ...value, access: event.target.checked ? 'full' : 'workspace' } }
                      })
                    }
                  />
                </label>
              )}
            </div>
          )
        })}
      </section>
      <section className="settings-section ai-preferences agent-projects" aria-label="Projects">
        <h4>Projects</h4>
        {settings.projects.map((project) => (
          <ProjectRow
            key={project.path}
            project={project}
            enabled={enabled}
            busy={busy}
            onToggle={(agent, on) =>
              void save({
                ...settings,
                projects: settings.projects.map((value) =>
                  value.path === project.path
                    ? { ...value, agents: on ? [...new Set([...value.agents, agent])] : value.agents.filter((a) => a !== agent) }
                    : value
                )
              })
            }
            onImport={(agent) => void run(() => window.volplane.importAgentProject({ agent, path: project.path }))}
            onRemove={() => void save({ ...settings, projects: settings.projects.filter((value) => value.path !== project.path) })}
          />
        ))}
        {suggested.length > 0 && (
          <>
            <h4>Found in Claude Code and Codex</h4>
            {suggested.slice(0, limit).map((project) => (
              <div key={project.path} className="preference-row agent-project" {...tip(project.path)}>
                <span className="brand-name">
                  {project.name}
                  {project.agents.map((agent) => (
                    <BrandMark key={agent} brand={agent} label={AGENT_NAMES[agent]} />
                  ))}
                </span>
                <button
                  type="button"
                  className="text-button accent"
                  disabled={busy}
                  onClick={() =>
                    void save({ ...settings, projects: [...settings.projects, { path: project.path, name: project.name, agents: project.agents }] })
                  }
                >
                  Add
                </button>
              </div>
            ))}
            {suggested.length > limit && (
              <button type="button" className="text-button" onClick={() => setLimit(suggested.length)}>
                Show more
              </button>
            )}
          </>
        )}
        <div className="setting-row button-row">
          <button type="button" disabled={busy} onClick={() => void run(() => window.volplane.addAgentProject({}))}>
            Add folder…
          </button>
          <button type="button" className="text-button" disabled={busy} onClick={() => void run(() => window.volplane.agents({ refresh: true }))}>
            Refresh projects
          </button>
        </div>
        <div className="setting-row">
          <span>
            New projects
            <Hint text="The folder where tasks may start new projects." />
            {settings.projectsFolder && <span className="setting-note">{settings.projectsFolder}</span>}
          </span>
          <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => window.volplane.chooseProjectsFolder({}))}>
            Choose folder…
          </button>
        </div>
        {error && (
          <p className="ai-error" role="alert">
            {error}
          </p>
        )}
      </section>
    </>
  )
}

// One project: the agents allowed in it, and Import for an agent that has not worked there yet.
function ProjectRow({
  project,
  enabled,
  busy,
  onToggle,
  onImport,
  onRemove
}: {
  project: AgentSettings['projects'][number]
  enabled: CodingAgent[]
  busy: boolean
  onToggle: (agent: CodingAgent, on: boolean) => void
  onImport: (agent: CodingAgent) => void
  onRemove: () => void
}) {
  return (
    <div className="preference-row agent-project" {...tip(project.path)}>
      <span>{project.name}</span>
      {AGENTS.map((agent) =>
        project.agents.includes(agent) ? (
          <label key={agent} className="agent-check">
            <input type="checkbox" checked disabled={busy} onChange={() => onToggle(agent, false)} />
            {AGENT_NAMES[agent]}
          </label>
        ) : enabled.includes(agent) ? (
          <button key={agent} type="button" className="text-button" disabled={busy} onClick={() => onImport(agent)}>
            Import to {AGENT_NAMES[agent]}
          </button>
        ) : null
      )}
      <button type="button" className="text-button" aria-label={`Remove ${project.name}`} disabled={busy} onClick={onRemove}>
        Remove
      </button>
    </div>
  )
}

const NEW = '\u0000new'
export const OWN_FOLDER = 'No project (a folder of its own)'
// The editable part of a coding card before it starts: agent, project and task.
export function AgentChoice<T extends { agent: CodingAgent; project: string | null; newProject: string | null; task: string }>({
  view,
  value,
  disabled,
  onChange
}: {
  view: AgentsView | null
  value: T
  disabled: boolean
  onChange: (value: T) => void
}) {
  const agents = AGENTS.filter((agent) => view?.settings.agents[agent].enabled && view.installs[agent])
  const projects: { path: string; name: string }[] = (view?.settings.projects ?? []).filter((project) => project.agents.includes(value.agent))
  const creating = value.project === null && value.newProject !== null
  return (
    <div className="ai-message-editor agent-editor">
      <label>
        Agent
        <select
          value={value.agent}
          // A card whose agent was turned off since can still move to one that is on.
          disabled={disabled || (agents.length < 2 && agents.includes(value.agent))}
          onChange={(event) => {
            const agent = event.target.value as CodingAgent
            const keep = view?.settings.projects.find((project) => project.path === value.project)?.agents.includes(agent)
            onChange({ ...value, agent, project: keep ? value.project : null })
          }}
        >
          {(agents.includes(value.agent) ? agents : [value.agent, ...agents]).map((agent) => (
            <option key={agent} value={agent} disabled={!agents.includes(agent)}>
              {AGENT_NAMES[agent]}
              {agents.includes(agent) ? '' : ' (off)'}
            </option>
          ))}
        </select>
      </label>
      <label>
        Project
        <select
          value={creating ? NEW : value.project ?? ''}
          disabled={disabled}
          onChange={(event) =>
            event.target.value === NEW
              ? onChange({ ...value, project: null, newProject: value.newProject ?? '' })
              : onChange({ ...value, project: event.target.value || null, newProject: null })
          }
        >
          <option value="">{OWN_FOLDER}</option>
          {projects.map((project) => (
            <option key={project.path} value={project.path}>
              {projects.some((other) => other !== project && other.name === project.name)
                ? `${project.name} (${project.path})`
                : project.name}
            </option>
          ))}
          {view?.settings.projectsFolder && <option value={NEW}>New project…</option>}
        </select>
      </label>
      {creating && (
        <label>
          Name
          <input
            aria-label="New project name"
            value={value.newProject ?? ''}
            maxLength={100}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, newProject: event.target.value })}
          />
        </label>
      )}
      <textarea
        aria-label="Task"
        value={value.task}
        maxLength={8000}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, task: event.target.value })}
      />
    </div>
  )
}

const RUN_LABEL = { running: 'Working', completed: 'Done', failed: 'Failed', cancelled: 'Stopped' } as const
// A started task as it stands: what the agent is doing, then what it reported.
export function AgentProgress({ task, fallback }: { task: AgentTask | null; fallback: { id: string; state: AgentTask['run']['state']; summary: string; error: string | null } }) {
  const run = task?.run ?? null
  const state = run?.state ?? fallback.state
  const summary = run?.summary || fallback.summary
  const error = run?.error ?? fallback.error
  const [busy, setBusy] = useState(false)
  return (
    <div className="agent-progress" role="status">
      <p className="ai-proposal-outcome">
        {RUN_LABEL[state]}
        {state === 'running' && run?.activity.length ? <span className="agent-activity">: {run.activity.at(-1)}</span> : null}
      </p>
      {state === 'completed' && summary && <p className="agent-summary">{summary}</p>}
      {state !== 'completed' && error && <p className="ai-note">{error}</p>}
      <div className="ai-proposal-actions">
        {state === 'running' && (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void window.volplane
                .cancelAgentTask({ id: fallback.id })
                .then(publish)
                .catch(() => {})
                .finally(() => setBusy(false))
            }}
          >
            Stop
          </button>
        )}
        {run && !(task?.workspace?.own && task.workspace.removed) && (
          <button type="button" className="text-button" onClick={() => void window.volplane.openAgentProject({ path: run.cwd }).catch(() => {})}>
            {task?.workspace?.own ? 'Open folder' : 'Open project'}
          </button>
        )}
      </div>
    </div>
  )
}
