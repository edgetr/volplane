import { isAbsolute, relative } from 'node:path'
import { AGENT_LIMITS } from './types'

// What a run's event stream has said so far. `outcome` is set only by the agent's own terminal
// event (Claude's `result`, Codex's `turn.completed` / `turn.failed`).
export type StreamState = {
  cwd: string
  sessionId: string | null
  summary: string
  activity: string[]
  error: string | null
  cost: number | null
  outcome: 'completed' | 'failed' | null
}

export function createStream(cwd: string): StreamState {
  return { cwd, sessionId: null, summary: '', activity: [], error: null, cost: null, outcome: null }
}

type Json = Record<string, unknown>

const record = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function parse(line: string): Json | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return record(JSON.parse(trimmed))
  } catch {
    return null
  }
}

export function oneLine(value: string, max: number = AGENT_LIMITS.activityLine): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const cap = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value)

function note(state: StreamState, line: string): void {
  state.activity.push(oneLine(line))
  if (state.activity.length > AGENT_LIMITS.activity) state.activity.splice(0, state.activity.length - AGENT_LIMITS.activity)
}

function shortPath(state: StreamState, path: unknown): string {
  const value = text(path) ?? ''
  if (!isAbsolute(value)) return value
  const rel = relative(state.cwd, value)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : value
}

// Codex runs commands as `/bin/zsh -lc '<command>'`; show the command.
function unwrapShell(command: string): string {
  const wrapped = command.match(/^\S*\/?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/)
  return wrapped?.[2] ?? command
}

function claudeTool(state: StreamState, name: string, input: Json): string {
  switch (name) {
    case 'Edit':
    case 'MultiEdit':
      return `Edited ${shortPath(state, input.file_path)}`
    case 'Write':
      return `Wrote ${shortPath(state, input.file_path)}`
    case 'NotebookEdit':
      return `Edited ${shortPath(state, input.notebook_path)}`
    case 'Read':
      return `Read ${shortPath(state, input.file_path)}`
    case 'Bash':
      return `Ran ${text(input.command) ?? 'a command'}`
    case 'Grep':
    case 'Glob':
      return `Searched for ${text(input.pattern) ?? 'files'}`
    case 'WebSearch':
      return `Searched the web for ${text(input.query) ?? ''}`
    case 'WebFetch':
      return `Fetched ${text(input.url) ?? 'a page'}`
    case 'Task':
    case 'Agent':
      return `Started a subagent${text(input.description) ? `: ${text(input.description)}` : ''}`
    case 'TodoWrite':
      return 'Updated the plan'
    default:
      return `Used ${name}`
  }
}

// One line of `claude -p --output-format stream-json --verbose`. Returns whether the state changed.
export function readClaude(state: StreamState, line: string): boolean {
  const event = parse(line)
  if (!event) return false
  switch (event.type) {
    case 'system': {
      const session = text(event.session_id)
      if (event.subtype !== 'init' || !session) return false
      state.sessionId = session
      return true
    }
    case 'assistant': {
      const content = record(event.message)?.content
      if (!Array.isArray(content)) return false
      let changed = false
      for (const raw of content) {
        const block = record(raw)
        if (block?.type === 'text' && text(block.text)?.trim()) {
          state.summary = cap(text(block.text)!.trim(), AGENT_LIMITS.summary)
          changed = true
        } else if (block?.type === 'tool_use' && text(block.name)) {
          note(state, claudeTool(state, text(block.name)!, record(block.input) ?? {}))
          changed = true
        }
      }
      return changed
    }
    case 'result': {
      const session = text(event.session_id)
      if (session) state.sessionId = session
      if (typeof event.total_cost_usd === 'number' && event.total_cost_usd >= 0) state.cost = event.total_cost_usd
      const result = text(event.result)?.trim() ?? ''
      if (event.subtype === 'success' && event.is_error !== true) {
        state.outcome = 'completed'
        if (result) state.summary = cap(result, AGENT_LIMITS.summary)
      } else {
        state.outcome = 'failed'
        const errors = Array.isArray(event.errors) ? event.errors.filter((e): e is string => typeof e === 'string') : []
        state.error = cap(oneLine(result || errors.join('; ') || text(event.subtype) || 'Failed', 10000), AGENT_LIMITS.error)
      }
      return true
    }
    default:
      return false
  }
}

function codexItem(state: StreamState, item: Json): boolean {
  switch (item.type) {
    case 'agent_message': {
      const message = text(item.text)?.trim()
      if (!message) return false
      state.summary = cap(message, AGENT_LIMITS.summary)
      return true
    }
    case 'command_execution': {
      const command = text(item.command)
      if (!command) return false
      const failed = typeof item.exit_code === 'number' && item.exit_code !== 0
      note(state, `Ran ${unwrapShell(command)}${failed ? ` (exit ${item.exit_code})` : ''}`)
      return true
    }
    case 'file_change': {
      if (!Array.isArray(item.changes) || item.status === 'failed') return false
      for (const raw of item.changes) {
        const change = record(raw)
        if (!change) continue
        const verb = change.kind === 'add' ? 'Created' : change.kind === 'delete' ? 'Deleted' : 'Edited'
        note(state, `${verb} ${shortPath(state, change.path)}`)
      }
      return item.changes.length > 0
    }
    case 'mcp_tool_call':
      note(state, `Used ${[text(item.server), text(item.tool)].filter(Boolean).join('.') || 'a tool'}`)
      return true
    case 'web_search':
      note(state, `Searched the web for ${text(item.query) ?? ''}`)
      return true
    case 'todo_list':
      note(state, 'Updated the plan')
      return true
    case 'error': {
      const message = text(item.message)
      if (!message) return false
      note(state, `Error: ${message}`)
      return true
    }
    default:
      return false
  }
}

// One line of `codex exec --json`. Returns whether the state changed.
export function readCodex(state: StreamState, line: string): boolean {
  const event = parse(line)
  if (!event) return false
  switch (event.type) {
    case 'thread.started': {
      const thread = text(event.thread_id)
      if (!thread) return false
      state.sessionId = thread
      return true
    }
    case 'item.completed': {
      const item = record(event.item)
      return item ? codexItem(state, item) : false
    }
    case 'turn.completed':
      state.outcome = 'completed'
      return true
    case 'turn.failed':
      state.outcome = 'failed'
      state.error = cap(oneLine(text(record(event.error)?.message) ?? 'Failed', 10000), AGENT_LIMITS.error)
      return true
    case 'error': {
      // Not terminal by itself (Codex reports reconnects this way); it explains a later exit.
      const message = text(event.message)
      if (!message) return false
      state.error = cap(oneLine(message, 10000), AGENT_LIMITS.error)
      return true
    }
    default:
      return false
  }
}
