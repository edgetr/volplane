import { AiChatItem, AiProposalEvent, AiTurnRecord } from '../src/shared/ai'
import { defaultWorkflow, WorkflowState } from '../src/shared/workflow'

// The repository's Volplane AI rows in memory, with the same rules as the SQLite tables
// (tests/ai-native-check.ts runs those): chats by account, turns by chat, deleted chats hidden
// and refusing turns, one summary per conversation, app settings, and each account's workflow state.
export function aiStore() {
  type Chat = AiChatItem & { accountId: string; deleted: boolean; usedAt: number; turns: AiTurnRecord[] }
  const chats: Chat[] = []
  const summaries = new Map<string, AiTurnRecord>()
  const settings = new Map<string, unknown>()
  const workflows = new Map<string, WorkflowState>()
  const workflow = (accountId: string) => workflows.get(accountId) ?? defaultWorkflow()
  const find = (accountId: string, id: string) =>
    chats.find((chat) => chat.accountId === accountId && chat.id === id)
  const item = ({ id, kind, threadId, title, createdAt, updatedAt }: Chat): AiChatItem => ({
    id,
    kind,
    threadId,
    title,
    createdAt,
    updatedAt
  })
  return {
    aiChats: (accountId: string, before: { updatedAt: number; id: string } | null = null, limit = 100) => {
      const list = chats
        .filter(
          (chat) =>
            chat.accountId === accountId &&
            !chat.deleted &&
            (!before || chat.updatedAt < before.updatedAt || (chat.updatedAt === before.updatedAt && chat.id < before.id))
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
        .map(item)
      return { chats: list.slice(0, limit), more: list.length > limit }
    },
    aiChat: (accountId: string, id: string) => {
      const chat = find(accountId, id)
      return chat ? { ...item(chat), deleted: chat.deleted } : null
    },
    aiTurns: (accountId: string, chatId: string, limit = 400) =>
      [...(find(accountId, chatId)?.turns ?? [])].sort((a, b) => a.completedAt - b.completedAt).slice(-limit),
    saveAiMemory: (accountId: string, chatId: string, id: string, checkpoint: AiTurnRecord['checkpoint']) => {
      const chat = find(accountId, chatId)
      const turn = chat?.turns.find(value => value.id === id)
      if (!turn || chat?.deleted) return false
      turn.checkpoint = checkpoint
      return true
    },
    aiTurnsById: (accountId: string, chatId: string, ids: string[]) =>
      [...(find(accountId, chatId)?.turns ?? [])]
        .filter((turn) => ids.includes(turn.id))
        .sort((a, b) => a.completedAt - b.completedAt),
    touchAiChat: (accountId: string, id: string, at = Date.now()) => {
      const chat = find(accountId, id)
      if (chat) chat.usedAt = Math.max(chat.usedAt, at)
    },
    saveAiTurns: (
      accountId: string,
      chat: Omit<AiChatItem, 'createdAt' | 'updatedAt'>,
      turns: AiTurnRecord[],
      expected = false,
      keep: string[] = []
    ) => {
      const values = turns.map((turn) => AiTurnRecord.parse(turn))
      let existing = find(accountId, chat.id)
      if (!values.length || (expected && !existing) || existing?.deleted || (existing && existing.kind !== chat.kind))
        return false
      const at = Math.max(...values.map((turn) => turn.completedAt))
      const created = !existing
      if (!existing) {
        existing = { ...AiChatItem.parse({ ...chat, createdAt: at, updatedAt: at }), accountId, deleted: false, usedAt: 0, turns: [] }
        chats.push(existing)
      }
      existing.updatedAt = Math.max(existing.updatedAt, at)
      for (const turn of values)
        if (!existing.turns.some((value) => value.id === turn.id)) existing.turns.push(turn)
      // Retention as AI_CHATS (1,000) in the repository: the chats answered or opened last, and
      // every chat open somewhere.
      if (created) {
        const kept = new Set([chat.id, ...keep])
        const removed = chats
          .filter((value) => value.accountId === accountId)
          .sort(
            (a, b) =>
              Math.max(b.updatedAt, b.usedAt) - Math.max(a.updatedAt, a.usedAt) || b.id.localeCompare(a.id)
          )
          .slice(1000)
          .filter((value) => !kept.has(value.id))
        for (const value of removed) chats.splice(chats.indexOf(value), 1)
      }
      return true
    },
    aiQuestions: (accountId: string, chatId: string) =>
      [...(find(accountId, chatId)?.turns ?? [])].sort((a, b) => a.completedAt - b.completedAt).map((turn) => turn.question),
    updateAiProposal: (
      accountId: string,
      chatId: string,
      turnId: string,
      proposalId: string,
      change: (event: AiProposalEvent) => AiProposalEvent | null
    ) => {
      const chat = find(accountId, chatId)
      if (!chat || chat.deleted) return null
      const turn = chat.turns.find((value) => value.id === turnId)
      const index = turn?.events?.findIndex((event) => event.type === 'proposal' && event.id === proposalId) ?? -1
      const current = index >= 0 ? turn!.events![index] : undefined
      if (current?.type !== 'proposal') return null
      // Stored as JSON, so a change never shares objects with the caller.
      const next = change(structuredClone(current))
      if (!next) return structuredClone(current)
      turn!.events![index] = AiProposalEvent.parse(structuredClone(next))
      return structuredClone(turn!.events![index] as AiProposalEvent)
    },
    recoverAiProposals: () => {
      for (const chat of chats)
        for (const turn of chat.turns)
          turn.events = turn.events?.map((event) =>
            event.type === 'proposal' && event.state === 'approving'
              ? { ...event, state: 'failed', outcome: { ...(event.outcome ?? {}), at: Date.now(), message: 'Interrupted.' } }
              : event
          )
    },
    setAiCost: (accountId: string, id: string, cost: number) => {
      for (const chat of chats)
        if (chat.accountId === accountId)
          for (const turn of chat.turns) if (turn.id === id) turn.cost = cost
      for (const [key, summary] of summaries)
        if (key.startsWith(`${accountId}\u0000`) && summary.id === id) summary.cost = cost
    },
    deleteAiChat: (accountId: string, id: string) => {
      for (let index = chats.length - 1; index >= 0; index--)
        if (chats[index]!.accountId === accountId && chats[index]!.deleted) chats.splice(index, 1)
      const chat = find(accountId, id)
      if (chat) chat.deleted = true
    },
    restoreAiChat: (accountId: string, id: string) => {
      const chat = find(accountId, id)
      if (!chat) return null
      chat.deleted = false
      return item(chat)
    },
    purgeAiChats: (accountId?: string) => {
      for (let index = chats.length - 1; index >= 0; index--)
        if ((accountId === undefined || chats[index]!.accountId === accountId) && chats[index]!.deleted)
          chats.splice(index, 1)
    },
    aiSummaryChat: (accountId: string, threadId: string, summaryId: string) =>
      chats
        .filter(
          (chat) =>
            chat.accountId === accountId &&
            chat.kind === 'summary' &&
            chat.threadId === threadId &&
            !chat.deleted &&
            chat.turns.some((turn) => turn.id === summaryId)
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null,
    aiSummary: (accountId: string, threadId: string) => summaries.get(`${accountId}\u0000${threadId}`) ?? null,
    saveAiSummary: (accountId: string, threadId: string, summary: AiTurnRecord) => {
      summaries.set(`${accountId}\u0000${threadId}`, AiTurnRecord.parse(summary))
    },
    setting: <T,>(key: string, parse: (value: unknown) => T, fallback: T): T => {
      if (!settings.has(key)) return fallback
      try {
        return parse(settings.get(key))
      } catch {
        return fallback
      }
    },
    saveSetting: (key: string, value: unknown) => {
      settings.set(key, JSON.parse(JSON.stringify(value)))
    },
    workflow,
    editWorkflow: (accountId: string, revision: number, edit: (state: WorkflowState) => void) => {
      const next = WorkflowState.parse(structuredClone(workflow(accountId)))
      if (next.revision !== revision) throw new Error('Personal settings changed. Reopen and try again.')
      edit(next)
      next.revision++
      workflows.set(accountId, next)
      return next
    },
    // What summaries read back when the harness has no mail of its own.
    messagesById: () => [],
    thread: () => null
  }
}
// Fills in the AI store on a fake repository that does not bring its own.
export function withAiStore<T extends object>(repo: T): T {
  const store = aiStore() as Record<string, unknown>
  for (const key of Object.keys(store)) if (!(key in repo)) (repo as Record<string, unknown>)[key] = store[key]
  return repo
}
