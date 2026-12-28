import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import { DraftView, MailtoFields } from '../shared/drafts'
import { Id, ID_PATTERN } from '../shared/id'
import {
  requests,
  envelope,
  Status,
  ReaderShortcut,
  UiCommandId,
  type Bridge,
  type Method,
  type Request,
  type Result
} from '../shared/contracts'
import { z } from 'zod'
import { AiStatus } from '../shared/ai'
import { AgentsViewSchema } from '../shared/agents'
import { Settings } from '../shared/settings'
import { UpdateStatus } from '../shared/updates'
import { AccountsView } from '../shared/accounts'

const closeRequest = z
  .object({ id: Id, token: z.string().uuid() })
  .strict()
const pendingCloses = new Map<string, { id: string; token: string }>()
const closeListeners = new Set<(request: { id: string; token: string }) => void>()
const flushRequest = z.object({ token: z.string().uuid() }).strict()
let pendingFlush: string | null = null
const flushListeners = new Set<(token: string) => void>()
let pendingOpen: string | null = null
const openListeners = new Set<(id: string) => void>()
let pendingThread: string | null = null
const threadListeners = new Set<(id: string) => void>()
const qualifiedOpen = z.object({ accountId: Id, id: Id }).strict()
type QualifiedOpen = z.infer<typeof qualifiedOpen>
const qualifiedEvents = (channel: string) => {
  let pending: QualifiedOpen | null = null
  const listeners = new Set<(value: QualifiedOpen) => void>()
  ipcRenderer.on(channel, (_event, value: unknown) => {
    const parsed = qualifiedOpen.safeParse(value)
    if (!parsed.success) return
    pending = parsed.data
    if (listeners.size) {
      for (const listener of listeners) listener(parsed.data)
      pending = null
    }
  })
  return (callback: (value: QualifiedOpen) => void) => {
    listeners.add(callback)
    const value = pending
    if (value) queueMicrotask(() => {
      if (listeners.has(callback) && pending === value) { pending = null; callback(value) }
    })
    return () => { listeners.delete(callback) }
  }
}
const accountThreadEvents = qualifiedEvents('volplane:open-account-thread')
const accountDraftEvents = qualifiedEvents('volplane:open-account-draft')
ipcRenderer.on('volplane:open-thread', (_event, id: unknown) => {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return
  pendingThread = id
  if (threadListeners.size) {
    for (const listener of threadListeners) listener(id)
    pendingThread = null
  }
})
// Releases Blink caches (decoded images, layout) left by closed message frames.
ipcRenderer.on('volplane:trim-memory', () => webFrame.clearCache())
ipcRenderer.on('volplane:open-draft', (_event, id: unknown) => {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return
  pendingOpen = id
  if (openListeners.size) {
    for (const listener of openListeners) listener(id)
    pendingOpen = null
  }
})
ipcRenderer.on('volplane:close-draft', (_event, value: unknown) => {
  const request = closeRequest.safeParse(value)
  if (!request.success) return
  pendingCloses.set(request.data.id, request.data)
  for (const listener of closeListeners) listener(request.data)
})
ipcRenderer.on('volplane:resume-draft', (_event, id: unknown) => {
  if (typeof id === 'string') pendingCloses.delete(id)
})
ipcRenderer.on('volplane:flush-input', (_event, value: unknown) => {
  const request = flushRequest.safeParse(value)
  if (!request.success) return
  pendingFlush = request.data.token
  for (const listener of flushListeners) listener(request.data.token)
})
ipcRenderer.on('volplane:resume-input', () => {
  pendingFlush = null
})

// A request the contract refuses is reported in words: a refinement's own sentence, never the
// validation dump.
function requestError(error: z.ZodError) {
  const custom = error.issues.find((issue) => issue.code === 'custom' && issue.message)
  return custom?.message ?? 'Volplane could not accept this request.'
}
async function call<M extends Method>(method: M, input: Request<M>): Promise<Result<M>> {
  const parsed = requests[method].safeParse(input)
  if (!parsed.success) throw new Error(requestError(parsed.error))
  const request = parsed.data
  const answer = envelope(method).safeParse(await ipcRenderer.invoke(`volplane:${method}`, request))
  if (!answer.success) throw new Error('Volplane could not read the reply to this request.')
  const response = answer.data as
    { ok: true; value: Result<M> } | { ok: false; error: { message: string } }
  if (!response.ok) throw new Error(response.error.message)
  return response.value as Result<M>
}
const bridge: Bridge = {
  onAccounts: callback => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const parsed = AccountsView.safeParse(value)
      if (parsed.success) callback(parsed.data)
    }
    ipcRenderer.on('volplane:accounts', listener)
    return () => ipcRenderer.removeListener('volplane:accounts', listener)
  },
  onOpenAccountThread: accountThreadEvents,
  onOpenAccountDraft: accountDraftEvents,
  onOpenAiChat: qualifiedEvents('volplane:open-ai-chat'),
  accounts: input => call('accounts', input),
  allInboxes: input => call('allInboxes', input),
  waiting: input => call('waiting', input),
  senderLogos: input => call('senderLogos', input),
  unsubscribe: input => call('unsubscribe', input),
  unsubscribed: input => call('unsubscribed', input),
  // Only a real file dropped by the user can supply a path. A script-created File has none.
  importGoogleClient: async file => {
    if (file === undefined) return call('importGoogleClient', {})
    const path = webUtils.getPathForFile(file)
    if (!path) throw new Error('Choose a downloaded Google JSON file from this computer.')
    return call('importGoogleClient', { path })
  },
  forgetGoogleClient: input => call('forgetGoogleClient', input),
  connectAccount: input => call('connectAccount', input),
  cancelAccountConnection: input => call('cancelAccountConnection', input),
  selectAccount: input => call('selectAccount', input),
  renameAccount: input => call('renameAccount', input),
  accountRemoval: input => call('accountRemoval', input),
  removeAccount: input => call('removeAccount', input),
  choosePhoto: input => call('choosePhoto', input),
  resetPhoto: input => call('resetPhoto', input),
  aiStatus: (input) => call('aiStatus', input),
  aiDeliveries: input => call('aiDeliveries', input),
  aiTrackDeliveries: input => call('aiTrackDeliveries', input),
  aiReceived: input => call('aiReceived', input),
  aiSetKey: (input) => call('aiSetKey', input),
  aiRemoveKey: (input) => call('aiRemoveKey', input),
  aiProvider: (input) => call('aiProvider', input),
  aiChatGpt: (input) => call('aiChatGpt', input),
  aiChatGptCancel: (input) => call('aiChatGptCancel', input),
  aiModels: (input) => call('aiModels', input),
  aiUsage: (input) => call('aiUsage', input),
  aiModel: (input) => call('aiModel', input),
  aiReasoning: (input) => call('aiReasoning', input),
  aiKeyScope: (input) => call('aiKeyScope', input),
  aiStyle: (input) => call('aiStyle', input),
  aiLearnStyle: (input) => call('aiLearnStyle', input),
  aiCancelStyle: (input) => call('aiCancelStyle', input),
  aiSaveStyle: (input) => call('aiSaveStyle', input),
  aiForgetStyle: (input) => call('aiForgetStyle', input),
  aiPreviewStyle: (input) => call('aiPreviewStyle', input),
  aiCancelPreview: (input) => call('aiCancelPreview', input),
  aiStyleConversations: (input) => call('aiStyleConversations', input),
  aiSource: (input) => call('aiSource', input),
  aiGenerate: (input) => call('aiGenerate', input),
  aiOrganize: (input) => call('aiOrganize', input),
  aiCancel: (input) => call('aiCancel', input),
  settings: (input) => call('settings', input),
  saveSettings: (input) => call('saveSettings', input),
  testNotification: (input) => call('testNotification', input),
  diskEncryption: (input) => call('diskEncryption', input),
  openFileVault: (input) => call('openFileVault', input),
  printMessages: (input) => call('printMessages', input),
  identities: (input) => call('identities', input),
  measureMessage: (input) => call('measureMessage', input),
  probeBody: (input) => call('probeBody', input),
  openInvite: (input) => call('openInvite', input),
  aiSummary: (input) => call('aiSummary', input),
  aiPreferences: (input) => call('aiPreferences', input),
  aiSavePreference: (input) => call('aiSavePreference', input),
  aiDeletePreference: (input) => call('aiDeletePreference', input),
  aiAutoDraftStatus: (input) => call('aiAutoDraftStatus', input),
  aiSaveAutoDraft: (input) => call('aiSaveAutoDraft', input),
  aiAutoDraft: (input) => call('aiAutoDraft', input),
  aiFiles: (input) => call('aiFiles', input),
  aiSaveFiles: (input) => call('aiSaveFiles', input),
  aiChooseFolder: (input) => call('aiChooseFolder', input),
  aiPeople: (input) => call('aiPeople', input),
  aiSavePerson: (input) => call('aiSavePerson', input),
  aiForgetPerson: (input) => call('aiForgetPerson', input),
  aiChats: (input) => call('aiChats', input),
  aiChat: (input) => call('aiChat', input),
  aiDeleteChat: (input) => call('aiDeleteChat', input),
  aiRestoreChat: (input) => call('aiRestoreChat', input),
  aiDecide: (input) => call('aiDecide', input),
  aiSend: (input) => call('aiSend', input),
  updateStatus: (input) => call('updateStatus', input),
  updateCheck: (input) => call('updateCheck', input),
  updateDownload: (input) => call('updateDownload', input),
  updateInstall: (input) => call('updateInstall', input),
  onUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const status = UpdateStatus.safeParse(value)
      if (status.success) callback(status.data)
    }
    ipcRenderer.on('volplane:update', listener)
    return () => ipcRenderer.removeListener('volplane:update', listener)
  },
  onAgents: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const parsed = AgentsViewSchema.safeParse(value)
      if (parsed.success) callback(parsed.data)
    }
    ipcRenderer.on('volplane:agents', listener)
    return () => ipcRenderer.removeListener('volplane:agents', listener)
  },
  agents: (input) => call('agents', input),
  saveAgents: (input) => call('saveAgents', input),
  addAgentProject: (input) => call('addAgentProject', input),
  importAgentProject: (input) => call('importAgentProject', input),
  chooseProjectsFolder: (input) => call('chooseProjectsFolder', input),
  cancelAgentTask: (input) => call('cancelAgentTask', input),
  openAgentProject: (input) => call('openAgentProject', input),
  onAiStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const parsed = AiStatus.safeParse(value)
      if (parsed.success) callback(parsed.data)
    }
    ipcRenderer.on('volplane:ai-status', listener)
    return () => ipcRenderer.removeListener('volplane:ai-status', listener)
  },
  bindReader: (input) => call('bindReader', input),
  releaseReader: (input) => call('releaseReader', input),
  workflow: (input) => call('workflow', input),
  saveSplits: (input) => call('saveSplits', input),
  saveAutomation: (input) => call('saveAutomation', input),
  correctSplit: (input) => call('correctSplit', input),
  forgetNoiseFeedback: (input) => call('forgetNoiseFeedback', input),
  restoreNoiseFeedback: (input) => call('restoreNoiseFeedback', input),
  assignSplit: (input) => call('assignSplit', input),
  saveContent: (input) => call('saveContent', input),
  deleteContent: (input) => call('deleteContent', input),
  contentFromDraft: (input) => call('contentFromDraft', input),
  selectSignature: (input) => call('selectSignature', input),
  insertContent: (input) => call('insertContent', input),
  contactContext: (input) => call('contactContext', input),
  copyContact: (input) => call('copyContact', input),
  publishCommands: (input) => call('publishCommands', input),
  onMenuCommand: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const parsed = UiCommandId.safeParse(value)
      if (parsed.success) callback(parsed.data)
    }
    ipcRenderer.on('volplane:menu-command', listener)
    return () => ipcRenderer.removeListener('volplane:menu-command', listener)
  },
  schedules: (input) => call('schedules', input),
  saveSchedule: (input) => call('saveSchedule', input),
  cancelSchedule: (input) => call('cancelSchedule', input),
  resumeSchedule: (input) => call('resumeSchedule', input),
  sends: (input) => call('sends', input),
  queueSend: (input) => call('queueSend', input),
  cancelSend: (input) => call('cancelSend', input),
  reconcileSend: (input) => call('reconcileSend', input),
  retrySend: (input) => call('retrySend', input),
  includeDraftAttachments: (input) => call('includeDraftAttachments', input),
  showDraft: (input) => call('showDraft', input),
  releaseComposer: (input) => call('releaseComposer', input),
  ackComposerClose: async (input) => {
    const result = await call('ackComposerClose', input)
    if (pendingCloses.get(input.id)?.token === input.token) pendingCloses.delete(input.id)
    return result
  },
  cancelComposerClose: (input) => call('cancelComposerClose', input),
  holdInput: (input) => call('holdInput', input),
  flushedInput: async (input) => {
    const result = await call('flushedInput', input)
    if (pendingFlush === input.token) pendingFlush = null
    return result
  },
  droppedInput: (input) => call('droppedInput', input),
  drafts: (input) => call('drafts', input),
  adoptDrafts: (input) => call('adoptDrafts', input),
  draft: (input) => call('draft', input),
  createDraft: (input) => call('createDraft', input),
  saveDraft: (input) => call('saveDraft', input),
  uploadDraft: (input) => call('uploadDraft', input),
  checkDraft: (input) => call('checkDraft', input),
  cancelDraftDiscard: input => call('cancelDraftDiscard', input),
  prepareDraftDiscard: input => call('prepareDraftDiscard', input),
  discardDraft: (input) => call('discardDraft', input),
  resolveDraft: (input) => call('resolveDraft', input),
  exportDraftRecovery: (input) => call('exportDraftRecovery', input),
  recoverDraftEdit: (input) => call('recoverDraftEdit', input),
  attachDraft: (input) => call('attachDraft', input),
  inlineDraft: (input) => call('inlineDraft', input),
  dropDraft: (input) => call('dropDraft', input),
  popoutDraft: (input) => call('popoutDraft', input),
  popinDraft: (input) => call('popinDraft', input),
  contacts: (input) => call('contacts', input),

  mailbox: (input) => call('mailbox', input),
  snapshot: (input) => call('snapshot', input),
  connect: (input) => call('connect', input),
  cancel: (input) => call('cancel', input),
  refresh: (input) => call('refresh', input),
  loadOlder: (input) => call('loadOlder', input),
  rearmOlder: (input) => call('rearmOlder', input),
  prefetch: (input) => call('prefetch', input),
  thread: (input) => call('thread', input),
  threadLabels: (input) => call('threadLabels', input),
  refreshThread: (input) => call('refreshThread', input),
  search: (input) => call('search', input),
  cancelSearch: (input) => call('cancelSearch', input),
  previewAttachment: (input) => call('previewAttachment', input),
  remoteImages: (input) => call('remoteImages', input),
  downloadAttachment: (input) => call('downloadAttachment', input),
  labels: (input) => call('labels', input),
  createLabel: (input) => call('createLabel', input),
  operations: (input) => call('operations', input),
  prepareAction: (input) => call('prepareAction', input),
  executeAction: (input) => call('executeAction', input),
  bulkAction: (input) => call('bulkAction', input),
  cancelAction: (input) => call('cancelAction', input),
  reconcileAction: (input) => call('reconcileAction', input),
  retryAction: (input) => call('retryAction', input),
  undoAction: (input) => call('undoAction', input),
  cleanPreview: (input) => call('cleanPreview', input),
  cleanStart: (input) => call('cleanStart', input),
  cleanControl: (input) => call('cleanControl', input),
  openLink: (input) => call('openLink', input),
  onReaderShortcut: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown, repeat: unknown) => {
      const shortcut = ReaderShortcut.safeParse(value)
      if (shortcut.success) callback(shortcut.data, repeat === true)
    }
    ipcRenderer.on('volplane:reader-shortcut', listener)
    return () => ipcRenderer.removeListener('volplane:reader-shortcut', listener)
  },
  onDraft: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const draft = DraftView.safeParse(value)
      if (draft.success) callback(draft.data)
    }
    ipcRenderer.on('volplane:draft', listener)
    return () => ipcRenderer.removeListener('volplane:draft', listener)
  },
  onCompose: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const fields = MailtoFields.safeParse(value)
      if (fields.success) callback(fields.data)
    }
    ipcRenderer.on('volplane:compose', listener)
    return () => ipcRenderer.removeListener('volplane:compose', listener)
  },
  onComposerCloseCancelled: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (typeof value === 'string' && ID_PATTERN.test(value)) callback(value)
    }
    ipcRenderer.on('volplane:resume-draft', listener)
    return () => ipcRenderer.removeListener('volplane:resume-draft', listener)
  },
  onCloseDraft: (callback) => {
    closeListeners.add(callback)
    for (const request of pendingCloses.values())
      queueMicrotask(() => {
        if (closeListeners.has(callback) && pendingCloses.get(request.id)?.token === request.token)
          callback(request)
      })
    return () => {
      closeListeners.delete(callback)
    }
  },
  onFlushInput: (callback) => {
    flushListeners.add(callback)
    const token = pendingFlush
    if (token)
      queueMicrotask(() => {
        if (flushListeners.has(callback) && pendingFlush === token) callback(token)
      })
    return () => {
      flushListeners.delete(callback)
    }
  },
  onDiscardInput: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const request = flushRequest.safeParse(value)
      if (request.success) callback(request.data.token)
    }
    ipcRenderer.on('volplane:discard-input', listener)
    return () => ipcRenderer.removeListener('volplane:discard-input', listener)
  },
  onInputResumed: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('volplane:resume-input', listener)
    return () => ipcRenderer.removeListener('volplane:resume-input', listener)
  },
  onOpenThread: (callback) => {
    threadListeners.add(callback)
    const id = pendingThread
    if (id) queueMicrotask(() => {
      if (threadListeners.has(callback) && pendingThread === id) {
        pendingThread = null
        callback(id)
      }
    })
    return () => {
      threadListeners.delete(callback)
    }
  },
  onOpenDraft: (callback) => {
    openListeners.add(callback)
    const id = pendingOpen
    if (id)
      queueMicrotask(() => {
        if (openListeners.has(callback) && pendingOpen === id) {
          pendingOpen = null
          callback(id)
        }
      })
    return () => {
      openListeners.delete(callback)
    }
  },
  onStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const status = Status.safeParse(value)
      if (status.success) callback(status.data)
    }
    ipcRenderer.on('volplane:status', listener)
    return () => ipcRenderer.removeListener('volplane:status', listener)
  },
  onSettings: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const settings = Settings.safeParse(value)
      if (settings.success) callback(settings.data)
    }
    ipcRenderer.on('volplane:settings', listener)
    return () => ipcRenderer.removeListener('volplane:settings', listener)
  }
}
if (process.isMainFrame) contextBridge.exposeInMainWorld('volplane', bridge)
