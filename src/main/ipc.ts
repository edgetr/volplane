import {
  app,
  clipboard,
  dialog,
  ipcMain,
  screen,
  shell,
  Menu,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebFrameMain
} from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { requests, results, type Method } from '../shared/contracts'
import type { MailService } from './service'
import { readGoogleClient } from './auth/import-google-client'
import type { Client } from './auth/credential-store'
import type { Accounts } from './accounts'
import { AppError, publicError } from './errors'
import type { AiService } from './ai/service'
import type { CodingAgents } from './agents'
const AGENT_METHODS: string[] = ['agents', 'saveAgents', 'addAgentProject', 'importAgentProject', 'chooseProjectsFolder', 'cancelAgentTask', 'openAgentProject']
import { AI_PROVIDERS } from '../shared/ai'
import type { Desktop } from './desktop'
import type { Updates } from './updates'
import { UPDATE_METHODS } from '../shared/updates'
import { measureDocument } from './measure'
import { probeBodies, probeBody, probeHost } from './probe'
import { passedResult } from './draft-html'
import { messageBodies } from '../shared/bodies'
import { darkTheme } from './frame'
import type { Thread } from '../shared/contracts'
import { measuredLayout } from './layouts'
import { openCalendarFile } from './mail/attachments'
import { copyableLink } from './text-menu'
import {
  READER_FRAME_NAME,
  SCROLL_COMMAND_IDS,
  isReaderFrameName,
  SEQUENCE_TIMEOUT,
  quickQuoteCommand,
  readerSequence,
  readerShortcut,
  startsSequence
} from '../shared/commands'

export function trustedSender(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  window: BrowserWindow,
  rendererUrl: string
) {
  return (
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url === rendererUrl
  )
}
export type TrustedWindow = {
  window: BrowserWindow
  rendererUrl: string
  draftId?: string
  accountId?: string
  composerAccountId?: string
  composerId?: string
  mailTasks?: number
  // The renderer holds reply text no composer has taken yet (see close.ts).
  input?: boolean
  closing?: { token: string; acknowledged: boolean }
}
export function registerIpc(
  window: BrowserWindow,
  rendererUrl: string,
  defaultService: MailService,
  windows = new Map<number, TrustedWindow>([[window.webContents.id, { window, rendererUrl }]]),
  composer: {
    popout: (id: string, accountId?: string) => Promise<void>
    popin: (id: string, window: BrowserWindow, accountId?: string) => Promise<void>
    discarded: (id: string, accountId?: string) => void
    // A mailto link the window followed: a new message there, filled in from the link.
    compose?: (url: string, window: BrowserWindow) => void
  } = { popout: async () => {}, popin: async () => {}, discarded: () => {} },
  windowClose?: {
    ack: (window: TrustedWindow, token: string) => void
    cancel: (window: TrustedWindow, token: string) => void
    flushed: (window: TrustedWindow, token: string, unsaved: boolean) => void
    dropped: (
      window: TrustedWindow,
      token: string,
      unsaved: boolean,
      drafts: { accountId: string; id: string; revision: number }[]
    ) => void
    collecting: (window: TrustedWindow) => boolean
    isQuitting: () => boolean
    generation: () => number
  },
  menu?: (
    window: BrowserWindow,
    input: import('../shared/contracts').Request<'publishCommands'>
  ) => void,
  ai?: AiService,
  aiStartupError?: string,
  desktop?: Desktop,
  updates?: Updates,
  accounts?: Accounts,
  agents?: CodingAgents
) {
  type Binding = {
    token: string
    source: import('../shared/contracts').Request<'bindReader'>
    hash: string
    name: string
  }
  const serviceFor = (owner: TrustedWindow, requested?: string) => {
    const accountId = owner.accountId ?? accounts?.selectedId() ?? undefined
    if (accounts && requested && requested !== accountId)
      throw new AppError('unauthorized', 'This window belongs to another mail account.')
    return accounts && accountId && accounts.has(accountId) ? accounts.service(accountId) : defaultService
  }
  const requestAccount = (value: unknown): string | undefined => {
    if (!value || typeof value !== 'object') return undefined
    const record = value as Record<string, unknown>
    if (typeof record.accountId === 'string') return record.accountId
    for (const key of ['source', 'ask', 'draft']) {
      const inner = record[key]
      if (inner && typeof inner === 'object' && 'accountId' in inner && typeof inner.accountId === 'string') return inner.accountId
    }
    return undefined
  }
  type DiscardPermit = { accountId: string; id: string; revision: number; due: number; expires: number }
  // Only the window that picked the file can use it. No credentials or paths in replies.
  const imports = new WeakMap<TrustedWindow, { handle: string; client: Client }>()
  const discardPermits = new WeakMap<TrustedWindow, Map<string, DiscardPermit>>()
  const readerBindings = new Map<number, Map<string, Binding>>()
  const readerCleanup = new Map<number, () => void>()
  const installReaderMenu = (owner: TrustedWindow) => {
    const contents = owner.window.webContents
    if (readerCleanup.has(contents.id)) return
    const bindings = new Map<string, Binding>()
    readerBindings.set(contents.id, bindings)
    const contextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams) => {
      const frame = params.frame
      if (!frame) return
      const binding = [...bindings.values()].find((binding) => frame.name === binding.name)
      if (!binding) return
      const frameToken = frame.frameToken,
        processId = frame.processId,
        treeId = frame.frameTreeNodeId
      let consumed = false,
        invalidated = false
      const expiresAt = Date.now() + 30000
      const valid = () => {
        try {
          if (
            Date.now() > expiresAt ||
            invalidated ||
            owner.window.isDestroyed() ||
            owner.closing ||
            owner.composerId ||
            contents.isDestroyed() ||
            bindings.get(binding.token) !== binding ||
            contents.mainFrame.url !== owner.rendererUrl ||
            !validQuoteFrame(frame, contents.mainFrame, binding.name) ||
            frame.frameToken !== frameToken ||
            frame.processId !== processId ||
            frame.frameTreeNodeId !== treeId ||
            contents.mainFrame.frames.filter((candidate) => candidate.name === binding.name)
              .length !== 1
          )
            return false
          return serviceFor(owner, binding.source.accountId).readerSource(binding.source) === binding.hash
        } catch {
          return false
        }
      }
      const text = params.selectionText
      const canQuote =
        valid() &&
        typeof text === 'string' &&
        !!text.trim() &&
        [...text].length <= 16384 &&
        Buffer.byteLength(text) <= 65536
      // Native selection is captured for this one native menu only. No renderer
      // selection latch, executable IPC, iframe bridge or clipboard round trip.
      const invalidate = () => {
        invalidated = true
      }
      frame.on('dom-ready', invalidate)
      contents.on('did-start-navigation', invalidate)
      const command = quickQuoteCommand(canQuote, () => {
        if (!canQuote || consumed || !valid()) return
        consumed = true
        try {
          const draft = serviceFor(owner, binding.source.accountId).quickQuote(binding.source, text)
          void composer.popin(draft.id, owner.window, draft.accountId).catch(() => {})
        } catch {
          /* A changed source leaves mail untouched; reopen its selection. */
        }
      })
      const link = copyableLink(params.linkURL)
      const menu = Menu.buildFromTemplate([
        { label: command.label, enabled: command.enabled, click: command.execute },
        { type: 'separator' },
        { role: 'copy' },
        ...(link ? [{ label: 'Copy Link', click: () => clipboard.writeText(link) }] : [])
      ])
      menu.popup({
        window: owner.window,
        callback: () => {
          invalidated = true
          if (!frame.isDestroyed()) frame.removeListener('dom-ready', invalidate)
          if (!contents.isDestroyed()) contents.removeListener('did-start-navigation', invalidate)
        }
      })
    }
    const clear = () => bindings.clear()
    contents.on('context-menu', contextMenu)
    contents.on('render-process-gone', clear)
    contents.on('did-navigate', clear)
    const cleanup = () => {
      if (!contents.isDestroyed()) {
        contents.removeListener('context-menu', contextMenu)
        contents.removeListener('render-process-gone', clear)
        contents.removeListener('did-navigate', clear)
      }
      readerBindings.delete(contents.id)
      readerCleanup.delete(contents.id)
    }
    contents.once('destroyed', cleanup)
    readerCleanup.set(contents.id, cleanup)
  }
  // What the windows show for the probe window (probe.ts): the theme mail is shown in, and whether
  // one of them is in view (a time limit passed while none is says nothing of a body).
  probeHost({
    dark: () => darkTheme(desktop?.settings().theme ?? 'system'),
    foreground: () => [...windows.values()].some(({ window }) => !window.isDestroyed() && window.isVisible() && !window.isMinimized())
  })
  // A conversation's bodies, prepared ahead of the window's asking (probe.ts); preparing them never
  // fails the read that handed them over.
  const probeThread = (thread: Thread) => {
    try {
      probeBodies(messageBodies(thread.messages))
    } catch {
      /* The window asks for what it opens. */
    }
  }
  // Conversations whose bodies were lately prepared ahead, so moving through the list doesn't read
  // them from the cache again each time.
  const probedAhead = new Set<string>()
  const methods = Object.keys(requests) as Method[]
  // Sender logos are asked for by every account whose rows All inboxes shows.
  const OWN_ACCOUNT_METHODS: Method[] = ['prepareAction', 'executeAction', 'bulkAction', 'undoAction', 'operations', 'cancelAction', 'reconcileAction', 'retryAction', 'labels', 'createLabel', 'senderLogos', 'aiReceived', 'cleanPreview', 'cleanStart', 'cleanControl']
  for (const method of methods) {
    ipcMain.handle(`volplane:${method}`, async (event, input: unknown) => {
      let taskOwner: TrustedWindow | undefined
      try {
        const owner = windows.get(event.sender.id)
        if (
          !owner ||
          owner.window.isDestroyed() ||
          !trustedSender(event, owner.window, owner.rendererUrl)
        )
          throw new AppError('unauthorized', 'This frame is not allowed to access Volplane.')
        const activeWindow = owner.window
        const admissionGeneration = windowClose?.generation()
        const request = requests[method].safeParse(input)
        if (!request.success) throw new AppError('invalid', 'Invalid Volplane request.')
        if (
          (windowClose?.isQuitting() || owner.closing) &&
          ![
            'saveDraft',
            'ackComposerClose',
            'cancelComposerClose',
            'holdInput',
            'flushedInput',
            'droppedInput',
            'draft',
            'snapshot',
            'showDraft'
          ].includes(method)
        )
          throw new AppError('busy', 'Finish closing the composer first.')
        if (
          method === 'saveDraft' &&
          (owner.closing?.acknowledged || (windowClose?.isQuitting() && !owner.closing))
        )
          throw new AppError('busy', 'This composer already acknowledged closing.')
        // Volplane's own update belongs to the main window; a composer window has no say in it.
        if (
          (UPDATE_METHODS as string[]).includes(method) &&
          (owner.draftId !== undefined || !updates)
        )
          throw new AppError('unauthorized', 'Only the main window manages updates.')
        // Coding agents are the Mac's, set up and stopped from the main window.
        if (AGENT_METHODS.includes(method) && (owner.draftId !== undefined || !agents))
          throw new AppError('unauthorized', 'Manage coding agents from the main window.')
        const accountManagement = ['accounts', 'importGoogleClient', 'forgetGoogleClient', 'connectAccount', 'cancelAccountConnection', 'selectAccount', 'renameAccount', 'accountRemoval', 'removeAccount', 'choosePhoto', 'resetPhoto'].includes(method)
        if (accountManagement && (owner.draftId || owner.accountId))
          throw new AppError('unauthorized', 'Manage mail accounts from the main window.')
        const requested = requestAccount(request.data)
        const discard = method === 'discardDraft' ? requests.discardDraft.parse(input) : null
        const permit = discard?.permit ? discardPermits.get(owner)?.get(discard.permit) : null
        if (discard?.permit && (!permit || permit.accountId !== discard.accountId || permit.id !== discard.id || permit.revision !== discard.revision || Date.now() < permit.due || Date.now() > permit.expires))
          throw new AppError('unauthorized', 'This delayed draft discard is no longer available.')
        // The main window's mail actions name their account, and an action still on its way when All
        // inboxes brings another account on screen (it follows the cursor) finishes in its own: its
        // execution, Undo and journal stay with that account's service. A composer window keeps
        // its one account.
        const ownAccount =
          !!accounts && !owner.accountId && owner.draftId === undefined && !!requested &&
          (OWN_ACCOUNT_METHODS as string[]).includes(method) && accounts.has(requested)
        const service = permit && accounts ? accounts.service(permit.accountId) : ownAccount ? accounts!.service(requested) : serviceFor(owner, accountManagement ? undefined : requested)
        const windowAccountId = owner.accountId ?? accounts?.selectedId() ?? service.status?.().account?.id
        const keysFor = (accountId: string | undefined) => {
          if (accountId !== undefined && accountId !== windowAccountId)
            throw new AppError('invalid', 'The account on screen changed. Check its AI keys and try again.')
        }
        // Selection cannot overtake a draft/save/send mutation already admitted
        // in this window. Read-only requests may finish in their original session. A mail action
        // the main window names its account for finishes in that account whatever comes on
        // screen meanwhile, so it holds no selection back.
        if (!ownAccount && ['createDraft', 'saveDraft', 'uploadDraft', 'checkDraft', 'discardDraft', 'resolveDraft', 'recoverDraftEdit', 'attachDraft', 'inlineDraft', 'dropDraft', 'queueSend', 'saveSchedule', 'executeAction', 'bulkAction', 'prepareAction', 'retrySend', 'retryAction', 'reconcileAction', 'undoAction', 'popoutDraft', 'popinDraft'].includes(method)) {
          taskOwner = owner
          owner.mailTasks = (owner.mailTasks ?? 0) + 1
        }
        let value: unknown
        if (method.startsWith('ai') && !ai) {
          if (method === 'aiStatus') return { ok: true, value: results.aiStatus.parse({
            connection: 'disconnected', provider: null,
            providers: AI_PROVIDERS.map((provider) => ({ provider, configured: false, lastFour: null, verifiedAt: null })),
            models: [], modelsAt: null, selectedModel: null, reasoning: 'default', modelState: 'empty',
            error: { message: aiStartupError ?? 'AI is unavailable. Restart Volplane to try again.', code: 'protected_storage_unavailable', param: null, status: null, requestId: null, recovery: 'stop' },
            notice: null, request: null, costs: []
          }) }
          throw new AppError('setup', aiStartupError ?? 'AI is unavailable. Restart Volplane to try again.')
        }
        switch (method) {
          case 'aiStatus': value = ai!.status(windowAccountId); break
          case 'aiDeliveries':
          case 'aiTrackDeliveries':
          case 'aiReceived': {
            if (owner.draftId || owner.accountId || !windowAccountId)
              throw new AppError('unauthorized', 'Manage deliveries from the main window.')
            if (method === 'aiDeliveries') value = ai!.deliveries(windowAccountId, requests.aiDeliveries.parse(input).all)
            else if (method === 'aiReceived') value = ai!.received(requests.aiReceived.parse(input))
            else {
              const request = requests.aiTrackDeliveries.parse(input)
              keysFor(request.accountId)
              value = ai!.trackDeliveries(request.accountId, request.enabled)
            }
            break
          }
          // Key settings act on the keys the window's account uses: its own, or the shared ones. One
          // made for another account (the window switched meanwhile) is refused.
          case 'aiSetKey': { const request = requests.aiSetKey.parse(input); keysFor(request.accountId); value = await ai!.setKey(request.provider, request.key, windowAccountId); break }
          case 'aiRemoveKey': { const request = requests.aiRemoveKey.parse(input); keysFor(request.accountId); value = await ai!.removeKey(request.provider, windowAccountId); break }
          case 'aiProvider': { const request = requests.aiProvider.parse(input); keysFor(request.accountId); value = await ai!.selectProvider(request.provider, windowAccountId); break }
          case 'aiChatGpt': { const request = requests.aiChatGpt.parse(input); keysFor(request.accountId); value = await ai!.connectChatGpt(windowAccountId); break }
          case 'aiChatGptCancel': value = ai!.cancelChatGpt(); break
          case 'aiKeyScope': { const request = requests.aiKeyScope.parse(input); value = await ai!.keyScope(request.accountId, request.own); break }
          case 'aiModels': value = await ai!.modelsRefresh(windowAccountId); break
          case 'aiUsage': value = await ai!.usage(windowAccountId); break
          case 'aiModel': { const request = requests.aiModel.parse(input); keysFor(request.accountId); value = await ai!.model(request.slug, windowAccountId); break }
          case 'aiReasoning': { const request = requests.aiReasoning.parse(input); keysFor(request.accountId); value = await ai!.reasoning(request.effort, windowAccountId, request.model); break }
          case 'aiSource': value = ai!.source(requests.aiSource.parse(input)).source; break
          case 'aiGenerate': value = ai!.generate(requests.aiGenerate.parse(input), windowAccountId, !!owner.accountId); break
          case 'aiOrganize': value = await ai!.organize(requests.aiOrganize.parse(input)); break
          case 'aiCancel': value = ai!.cancel(requests.aiCancel.parse(input).id); break
          case 'updateStatus': value = updates!.status(); break
          case 'updateCheck': value = await updates!.check(true); break
          case 'updateDownload': value = updates!.download(); break
          case 'updateInstall': value = updates!.install(); break
          case 'settings': value = desktop!.settings(); break
          case 'testNotification': value = await desktop!.testNotification(); break
          case 'diskEncryption': value = await desktop!.diskEncryption(); break
          case 'openFileVault': value = await desktop!.openFileVault(); break
          case 'saveSettings': value = desktop!.saveSettings(requests.saveSettings.parse(input)); break
          case 'printMessages': {
            const request = requests.printMessages.parse(input)
            value = await desktop!.print(owner.window, request.accountId, request.threadId, request.messageIds, request.pdf)
            break
          }
          case 'measureMessage': {
            const request = requests.measureMessage.parse(input)
            // Measured on the screen the window is on, at its pixel density there.
            const display = screen.getDisplayMatching(activeWindow.getBounds())
            const density = display.scaleFactor * activeWindow.webContents.getZoomFactor()
            // A body measured before (the same document, width, theme and density) is answered
            // from the cache's stored layouts, also after a restart.
            const { layout: _layout, ...measured } = request
            value = await measuredLayout(service, request, density, app.getVersion(), () =>
              measureDocument(request.html, request.width, {
                ...measured,
                screen: { x: display.bounds.x, y: display.bounds.y, density }
              })
            )
            break
          }
          case 'probeBody':
            {
              const answer = await probeBody(requests.probeBody.parse(input).html)
              // A run that said nothing of the body is no answer to keep: the window asks again.
              if (answer === 'unknown') throw new AppError('busy', 'This message could not be prepared yet.')
              value = answer
            }
            break
          case 'openInvite':
            await openCalendarFile(service.inviteSource(requests.openInvite.parse(input)), (path) =>
              shell.openPath(path)
            )
            value = null
            break
          case 'identities': value = await service.identities(requests.identities.parse(input)); break
          case 'aiSummary': value = ai!.summary(requests.aiSummary.parse(input)); break
          case 'aiPreferences': value = ai!.preferences(requests.aiPreferences.parse(input).accountId); break
          case 'aiSavePreference': value = ai!.savePreference(requests.aiSavePreference.parse(input)); break
          case 'aiDeletePreference': value = ai!.deletePreference(requests.aiDeletePreference.parse(input)); break
          case 'agents': value = await agents!.view(requests.agents.parse(input).refresh); break
          case 'saveAgents': value = await agents!.save(requests.saveAgents.parse(input)); break
          case 'addAgentProject': {
            const chosen = await dialog.showOpenDialog(activeWindow, { title: 'Add a project', properties: ['openDirectory', 'createDirectory'] })
            value = chosen.canceled || !chosen.filePaths[0] ? await agents!.view() : await agents!.addProject(chosen.filePaths[0])
            break
          }
          case 'importAgentProject': { const request = requests.importAgentProject.parse(input); value = await agents!.importProject(request.agent, request.path); break }
          case 'chooseProjectsFolder': {
            const chosen = await dialog.showOpenDialog(activeWindow, { title: 'Choose where new projects go', properties: ['openDirectory', 'createDirectory'] })
            value = chosen.canceled || !chosen.filePaths[0] ? await agents!.view() : await agents!.setProjectsFolder(chosen.filePaths[0])
            break
          }
          case 'cancelAgentTask': value = await agents!.cancel(requests.cancelAgentTask.parse(input).id); break
          case 'openAgentProject': {
            const path = requests.openAgentProject.parse(input).path
            if (!agents!.openable(path)) throw new AppError('invalid', 'That project is not in Volplane.')
            const failed = await shell.openPath(path)
            if (failed) throw new AppError('invalid', 'The project folder could not be opened.')
            value = null
            break
          }
          case 'aiAutoDraftStatus': value = ai!.autoDraftStatus(requests.aiAutoDraftStatus.parse(input).accountId); break
          case 'aiSaveAutoDraft': value = ai!.saveAutoDraft(requests.aiSaveAutoDraft.parse(input)); break
          case 'aiAutoDraft': value = ai!.autoDraft(requests.aiAutoDraft.parse(input)); break
          case 'aiFiles': value = ai!.files(); break
          case 'aiSaveFiles': value = ai!.saveFiles(requests.aiSaveFiles.parse(input)); break
          case 'aiChooseFolder': {
            const chosen = await dialog.showOpenDialog(activeWindow, { title: 'Choose a folder for Volplane AI', properties: ['openDirectory', 'createDirectory'] })
            value = chosen.canceled || !chosen.filePaths[0] ? ai!.files() : ai!.addFolder(chosen.filePaths[0])
            break
          }
          case 'aiPeople': value = ai!.people(requests.aiPeople.parse(input).accountId); break
          case 'aiSavePerson': value = ai!.savePerson(requests.aiSavePerson.parse(input)); break
          case 'aiForgetPerson': value = ai!.forgetPerson(requests.aiForgetPerson.parse(input)); break
          // The writing style studio works on the account on screen in this window.
          case 'aiStyle': { const request = requests.aiStyle.parse(input); keysFor(request.accountId); value = ai!.style(request.accountId); break }
          case 'aiLearnStyle': { const request = requests.aiLearnStyle.parse(input); keysFor(request.accountId); value = ai!.learnStyle(request.accountId); break }
          case 'aiCancelStyle': { const request = requests.aiCancelStyle.parse(input); value = ai!.cancelStyle(request.accountId); break }
          case 'aiSaveStyle': { const request = requests.aiSaveStyle.parse(input); keysFor(request.accountId); value = ai!.saveStyle(request); break }
          case 'aiForgetStyle': { const request = requests.aiForgetStyle.parse(input); keysFor(request.accountId); value = ai!.forgetStyle(request.accountId); break }
          case 'aiPreviewStyle': { const request = requests.aiPreviewStyle.parse(input); keysFor(request.accountId); value = ai!.previewStyle(request); break }
          case 'aiCancelPreview': { const request = requests.aiCancelPreview.parse(input); value = ai!.cancelPreview(request.accountId); break }
          case 'aiStyleConversations': { const request = requests.aiStyleConversations.parse(input); keysFor(request.accountId); value = ai!.styleConversations(request.accountId); break }
          case 'aiChats': { const request = requests.aiChats.parse(input); value = ai!.chats(request.accountId, request.before ?? null); break }
          case 'aiChat': value = ai!.chat(requests.aiChat.parse(input)); break
          case 'aiDeleteChat': value = ai!.deleteChat(requests.aiDeleteChat.parse(input)); break
          case 'aiRestoreChat': value = ai!.restoreChat(requests.aiRestoreChat.parse(input)); break
          case 'aiSend': value = await ai!.send(requests.aiSend.parse(input)); break
          case 'aiDecide': {
            // Open in composer shows the card's draft in this window's composer.
            const decided = await ai!.decide(requests.aiDecide.parse(input))
            if (decided.open) await composer.popin(decided.open, activeWindow, decided.openAccountId).catch(() => {})
            value = decided.event
            break
          }
          case 'bindReader': {
            const source = requests.bindReader.parse(input)
            installReaderMenu(owner)
            const token = randomUUID(),
              name = `${READER_FRAME_NAME}:${token}`
            const bindings = readerBindings.get(event.sender.id)!
            for (const [old, value] of bindings)
              if (value.source.messageId === source.messageId) bindings.delete(old)
            if (bindings.size >= 100) throw new AppError('busy', 'Too many message readers.')
            bindings.set(token, { token, name, source, hash: service.readerSource(source) })
            value = { token, name }
            break
          }
          case 'releaseReader':
            readerBindings.get(event.sender.id)?.delete(requests.releaseReader.parse(input).token)
            value = null
            break
          case 'workflow':
            value = service.workflow(requests.workflow.parse(input))
            break
          case 'saveSplits':
            value = service.saveSplits(requests.saveSplits.parse(input))
            break
          case 'saveAutomation': {
            const request = requests.saveAutomation.parse(input)
            const saved = service.saveAutomation(request)
            value = saved
            ai?.topicsChanged(request.accountId)
            // Enabling either sorter evaluates waiting mail without requiring another sync.
            if (saved.noiseSorting || (saved.autoOrganize && saved.topicOrganize))
              queueMicrotask(() => ai?.topicsDue(request.accountId))
            break
          }
          case 'correctSplit': {
            const request = requests.correctSplit.parse(input)
            value = service.correctSplit(request)
            ai?.topicsChanged(request.accountId)
            break
          }
          case 'forgetNoiseFeedback': {
            const request = requests.forgetNoiseFeedback.parse(input)
            value = service.forgetNoiseFeedback(request)
            ai?.topicsChanged(request.accountId)
            break
          }
          case 'restoreNoiseFeedback': {
            const request = requests.restoreNoiseFeedback.parse(input)
            value = service.restoreNoiseFeedback(request)
            ai?.topicsChanged(request.accountId)
            break
          }
          case 'assignSplit':
            value = service.assignSplit(requests.assignSplit.parse(input))
            break
          case 'saveContent':
            value = service.saveContent(requests.saveContent.parse(input))
            break
          case 'deleteContent':
            value = service.deleteContent(requests.deleteContent.parse(input))
            break
          case 'contentFromDraft':
            value = service.contentFromDraft(requests.contentFromDraft.parse(input))
            break
          case 'selectSignature':
            value = service.selectSignature(requests.selectSignature.parse(input))
            break
          case 'insertContent':
            value = service.insertContent(requests.insertContent.parse(input))
            break
          case 'contactContext':
            value = service.contactContext(requests.contactContext.parse(input))
            break
          case 'copyContact':
            value = service.copyContact(requests.copyContact.parse(input))
            break
          case 'publishCommands':
            menu?.(activeWindow, requests.publishCommands.parse(input))
            value = null
            break
          case 'schedules':
            value = service.schedules(requests.schedules.parse(input))
            break
          case 'saveSchedule':
            value = await service.saveSchedule(requests.saveSchedule.parse(input))
            break
          case 'cancelSchedule':
            value = service.cancelSchedule(requests.cancelSchedule.parse(input))
            break
          case 'resumeSchedule':
            value = await service.resumeSchedule(requests.resumeSchedule.parse(input))
            break
          case 'sends':
            value = service.sends(requests.sends.parse(input))
            break
          case 'recoverDraftEdit': {
            value = service.recoverDraftEdit(requests.recoverDraftEdit.parse(input))
            await composer.popout((value as { id: string }).id, service.status().account?.id)
            break
          }
          case 'queueSend':
            value = await service.queueSend(requests.queueSend.parse(input))
            break
          case 'cancelSend':
            value = service.cancelSend(requests.cancelSend.parse(input))
            break
          case 'reconcileSend':
            value = await service.reconcileSend(requests.reconcileSend.parse(input))
            break
          case 'retrySend':
            value = await service.retrySend(requests.retrySend.parse(input))
            break
          case 'includeDraftAttachments':
            value = await service.includeDraftAttachments(
              requests.includeDraftAttachments.parse(input)
            )
            break
          case 'showDraft': {
            const key = requests.showDraft.parse(input)
            if ((windowClose?.isQuitting() || owner.closing) && owner.composerId !== key.id)
              throw new AppError('busy', 'Finish closing the composer first.')
            const draft = service.draft(key)
            owner.composerId = draft.id
            owner.composerAccountId = draft.accountId
            value = draft
            break
          }
          case 'releaseComposer': {
            const key = requests.releaseComposer.parse(input)
            service.draft(key)
            if (owner.composerId === key.id) { owner.composerId = undefined; owner.composerAccountId = undefined }
            value = null
            break
          }
          case 'ackComposerClose': {
            const key = requests.ackComposerClose.parse(input)
            const draft = service.draft(key)
            if (owner.composerId !== key.id || draft.revision < key.revision)
              throw new AppError('invalid', 'Draft close was not acknowledged.')
            windowClose?.ack(owner, key.token)
            value = null
            break
          }
          case 'cancelComposerClose': {
            const key = requests.cancelComposerClose.parse(input)
            service.draft(key)
            if (owner.composerId === key.id) windowClose?.cancel(owner, key.token)
            value = null
            break
          }
          case 'holdInput':
            owner.input = requests.holdInput.parse(input).held
            value = null
            break
          case 'flushedInput': {
            const answer = requests.flushedInput.parse(input)
            windowClose?.flushed(owner, answer.token, answer.unsaved)
            value = null
            break
          }
          case 'droppedInput': {
            const answer = requests.droppedInput.parse(input)
            if (accounts && answer.drafts.some(draft => draft.accountId !== windowAccountId)) throw new AppError('unauthorized', 'This reply belongs to another mail account.')
            windowClose?.dropped(owner, answer.token, answer.unsaved, answer.drafts)
            value = null
            break
          }
          case 'drafts':
            value = service.drafts(requests.drafts.parse(input))
            break
          case 'adoptDrafts':
            value = await service.adoptDrafts(requests.adoptDrafts.parse(input))
            break
          case 'draft':
            value = service.draft(requests.draft.parse(input))
            break
          case 'createDraft':
            value = await service.createDraft(requests.createDraft.parse(input))
            // A closing window takes no new composer once its composer stage began: quit or the
            // close would never ask it to save. While the window still saves typed input, a reply
            // draft that was being made is where that text goes.
            if (
              !windowClose?.collecting(owner) &&
              (windowClose?.isQuitting() ||
                admissionGeneration !== windowClose?.generation() ||
                owner.closing)
            )
              throw new AppError(
                'cancelled',
                'The new draft is saved locally. Reopen it from Drafts.'
              )
            owner.composerId = (value as { id: string }).id
            owner.composerAccountId = service.status?.().account?.id
            break
          case 'saveDraft':
            value = service.saveDraft(requests.saveDraft.parse(input))
            break
          case 'uploadDraft':
            value = await service.uploadDraft(requests.uploadDraft.parse(input))
            break
          case 'checkDraft':
            value = await service.checkDraft(requests.checkDraft.parse(input))
            break
          case 'cancelDraftDiscard': discardPermits.get(owner)?.delete(requests.cancelDraftDiscard.parse(input).permit); value = null; break
          case 'prepareDraftDiscard': {
            const key = requests.prepareDraftDiscard.parse(input)
            const draft = service.draft(key)
            if (draft.revision !== key.revision || draft.state === 'discarded') throw new AppError('invalid', 'This draft changed before discarding.')
            const permits = discardPermits.get(owner) ?? new Map<string, DiscardPermit>()
            for (const [token, value] of permits) if (value.expires < Date.now()) permits.delete(token)
            if (permits.size >= 1000) throw new AppError('busy', 'Too many draft discards are waiting.')
            const token = randomUUID(), now = Date.now()
            permits.set(token, { ...key, due: now + 10000, expires: now + 1800000 })
            discardPermits.set(owner, permits)
            value = { permit: token, dueAt: now + 10000 }
            break
          }
          case 'discardDraft':
            if (discard?.permit) discardPermits.get(owner)?.delete(discard.permit)
            value = await service.discardDraft(requests.discardDraft.parse(input))
            break
          case 'resolveDraft':
            value = service.resolveDraft(requests.resolveDraft.parse(input))
            break
          case 'contacts':
            value = service.contacts(requests.contacts.parse(input))
            break
          case 'exportDraftRecovery':
            value = await service.exportDraftRecovery(
              activeWindow,
              requests.exportDraftRecovery.parse(input)
            )
            break
          case 'attachDraft':
            value = await service.attachDraft(activeWindow, requests.attachDraft.parse(input))
            break
          case 'inlineDraft':
            value = service.inlineDraft(requests.inlineDraft.parse(input))
            break
          case 'dropDraft':
            value = service.dropDraft(requests.dropDraft.parse(input))
            break
          case 'popoutDraft': {
            const draft = service.draft(requests.popoutDraft.parse(input))
            await composer.popout(draft.id, draft.accountId)
            value = null
            break
          }
          case 'popinDraft': {
            const draft = service.draft(requests.popinDraft.parse(input))
            value = null
            await composer.popin(draft.id, activeWindow, draft.accountId)
            break
          }
          case 'mailbox':
            value = service.mailbox(requests.mailbox.parse(input))
            break
          case 'accounts': value = accounts?.view(); break
          case 'importGoogleClient': {
            let { path } = requests.importGoogleClient.parse(input)
            if (!path) {
              const chosen = await dialog.showOpenDialog(activeWindow, {
                title: 'Choose your Google Desktop client',
                properties: ['openFile'],
                filters: [{ name: 'Google credentials', extensions: ['json'] }]
              })
              if (chosen.canceled || !chosen.filePaths[0]) { value = null; break }
              path = chosen.filePaths[0]
            }
            const { client, project } = await readGoogleClient(path)
            const handle = randomUUID()
            imports.set(owner, { handle, client })
            value = { handle, project }
            break
          }
          case 'forgetGoogleClient': {
            if (imports.get(owner)?.handle === requests.forgetGoogleClient.parse(input).handle)
              imports.delete(owner)
            value = null
            break
          }
          case 'connectAccount': {
            const options = requests.connectAccount.parse(input)
            const staged = imports.get(owner)
            if (options.clientHandle && staged?.handle !== options.clientHandle)
              throw new AppError('setup', 'Choose your Google JSON file again.')
            value = await accounts!.connect(options, options.clientHandle ? staged?.client : undefined)
            if (options.clientHandle && imports.get(owner) === staged) imports.delete(owner)
            break
          }
          case 'cancelAccountConnection': accounts?.cancelConnection(); value = null; break
          case 'selectAccount': {
            if (owner.input || owner.composerId || owner.mailTasks) throw new AppError('busy', 'Save the open draft and reply before switching accounts.')
            ai?.accountChanged()
            value = accounts!.select(requests.selectAccount.parse(input).accountId)
            activeWindow.webContents.send('volplane:ai-status', ai?.status(accounts!.selectedId() ?? undefined))
            readerBindings.get(event.sender.id)?.clear()
            break
          }
          case 'renameAccount': { const r = requests.renameAccount.parse(input); value = accounts!.rename(r.accountId, r.label); break }
          case 'accountRemoval': value = accounts!.removal(requests.accountRemoval.parse(input).accountId); break
          case 'removeAccount': {
            const { accountId } = requests.removeAccount.parse(input)
            // The window closes any reply or composer of the account first (prepareAccountChange);
            // one still open here is held back like a switch is.
            if (accountId === accounts!.selectedId() && (owner.input || owner.composerId || owner.mailTasks))
              throw new AppError('busy', 'Save the open draft and reply before removing this account.')
            const onScreen = accounts!.selectedId() === accountId
            value = await accounts!.remove(accountId, ai ? { removing: (id) => ai.accountRemoving(id), removed: (id) => ai.accountRemoved(id) } : undefined)
            if (onScreen) ai?.accountChanged()
            agents?.forgetAccount(accountId)
            // A composer window of the account has nothing left to write to.
            for (const entry of [...windows.values()])
              if (entry.draftId !== undefined && entry.accountId === accountId && !entry.window.isDestroyed()) entry.window.destroy()
            desktop?.badge(accountId)
            activeWindow.webContents.send('volplane:ai-status', ai?.status(accounts!.selectedId() ?? undefined))
            readerBindings.get(event.sender.id)?.clear()
            break
          }
          case 'choosePhoto': {
            const { accountId } = requests.choosePhoto.parse(input)
            const chosen = await dialog.showOpenDialog(activeWindow, {
              title: 'Choose a photo',
              properties: ['openFile'],
              filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }]
            })
            const path = chosen.canceled ? undefined : chosen.filePaths[0]
            if (!path) { value = accounts!.view(); break }
            const info = await stat(path)
            if (!info.isFile() || info.size > 20000000) throw new AppError('invalid', 'Choose an image under 20 MB.')
            value = accounts!.setPhoto(accountId, await readFile(path))
            break
          }
          case 'resetPhoto': value = accounts!.setPhoto(requests.resetPhoto.parse(input).accountId, null); break
          case 'snapshot': {
            const window = requests.snapshot.parse(input)
            value = accounts ? accounts.snapshot(owner.accountId, window) : service.snapshot(window)
            break
          }
          // Every account's Inbox together, for the main window; a composer window has one account.
          case 'allInboxes': {
            const window = requests.allInboxes.parse(input)
            if (owner.draftId !== undefined || owner.accountId)
              throw new AppError('unauthorized', 'All inboxes belong to the main window.')
            if (accounts) value = accounts.allInboxes(window)
            else {
              const fresh = service.snapshot(window)
              const accountId = fresh.status.account?.id
              value = {
                rows: accountId ? fresh.rows.map((row) => ({ ...row, accountId })) : [],
                total: fresh.total ?? fresh.rows.length,
                rest: !!fresh.rest
              }
            }
            break
          }
          // The account on screen's conversations waiting on the user's reply, or with `all` every
          // account's (the main window only).
          case 'waiting': {
            const request = requests.waiting.parse(input)
            if (request.all && (owner.draftId !== undefined || owner.accountId))
              throw new AppError('unauthorized', 'All inboxes belong to the main window.')
            value = request.all && accounts ? accounts.waiting() : service.waiting()
            break
          }
          case 'senderLogos':
            value = await service.senderLogos(requests.senderLogos.parse(input))
            break
          case 'unsubscribed':
            value = service.unsubscribed(requests.unsubscribed.parse(input))
            break
          // The user's click on Unsubscribe: one-click from main, a mailto: in a new message in this
          // window, or the link in the browser.
          case 'unsubscribe': {
            const outcome = await service.unsubscribe(requests.unsubscribe.parse(input))
            if (outcome.kind === 'mailto') composer.compose?.(outcome.url, activeWindow)
            else if (outcome.kind === 'browser') await shell.openExternal(outcome.url)
            value =
              outcome.kind === 'failed'
                ? { result: 'failed', message: outcome.message }
                : { result: outcome.kind }
            break
          }
          case 'connect':
            // No account yet: the sign-in that adds one. An account whose credentials no longer
            // unlock can't refresh them: it signs in again, for the same mailbox.
            value = accounts && !accounts.selectedId()
              ? (await accounts.connect({ provider: 'gmail' })).status
              : accounts && accounts.locked(accounts.selectedId()!)
                ? (await accounts.reconnect(accounts.selectedId()!)).status
                : await service.connect()
            break
          case 'cancel':
            accounts?.cancelConnection()
            value = await service.cancel()
            break
          case 'refresh':
            value = await service.refresh()
            break
          case 'loadOlder':
            value = await service.loadOlder(requests.loadOlder.parse(input))
            break
          case 'rearmOlder':
            value = service.rearmOlder(requests.rearmOlder.parse(input))
            break
          case 'prefetch': {
            const request = requests.prefetch.parse(input)
            value = service.prefetch(request)
            // The bodies of those already downloaded are prepared ahead, once the answer has gone:
            // the conversation at the cursor and the next two, the ones most likely opened next.
            const ahead = request.threadIds.slice(0, 3).filter((id) => !probedAhead.has(`${request.accountId}/${id}`))
            if (ahead.length)
              setImmediate(() => {
                try {
                  // The next conversation last, so it is prepared first.
                  for (const id of [...ahead].reverse()) {
                    const bodies = service.cachedBodies([id])
                    // One not downloaded yet is looked at again next time.
                    if (!bodies.length) continue
                    probedAhead.add(`${request.accountId}/${id}`)
                    if (probedAhead.size > 500) probedAhead.delete(probedAhead.values().next().value!)
                    probeBodies(bodies)
                  }
                } catch {
                  /* The cache closed meanwhile: the window asks for what it opens. */
                }
              })
            break
          }
          case 'thread':
            value = service.thread(requests.thread.parse(input).id)
            // Its bodies are prepared at once, so the answer is usually there when the window asks.
            probeThread(value as Thread)
            break
          case 'threadLabels':
            value = service.threadLabels(requests.threadLabels.parse(input).id)
            break
          case 'refreshThread':
            value = await service.refreshThread(requests.refreshThread.parse(input))
            probeThread(value as Thread)
            break
          case 'search':
            value = await service.search(requests.search.parse(input))
            break
          case 'cancelSearch':
            value = service.cancelSearch(requests.cancelSearch.parse(input))
            break
          case 'previewAttachment':
            value = await service.previewAttachment(requests.previewAttachment.parse(input))
            break
          case 'remoteImages':
            value = await service.remoteImages(requests.remoteImages.parse(input))
            break
          case 'downloadAttachment':
            value = await service.downloadAttachment(
              activeWindow,
              requests.downloadAttachment.parse(input)
            )
            break
          case 'labels':
            value = await service.labels(requests.labels.parse(input))
            break
          case 'createLabel':
            value = await service.createLabel(requests.createLabel.parse(input))
            break
          case 'operations':
            value = service.operations(requests.operations.parse(input))
            break
          case 'prepareAction':
            value = await service.prepareAction(requests.prepareAction.parse(input))
            break
          case 'executeAction':
            value = await service.executeAction(requests.executeAction.parse(input))
            break
          case 'bulkAction':
            value = await service.bulkAction(requests.bulkAction.parse(input))
            break
          case 'cancelAction':
            value = service.cancelAction(requests.cancelAction.parse(input))
            break
          case 'reconcileAction':
            value = await service.reconcileAction(requests.reconcileAction.parse(input))
            break
          case 'retryAction':
            value = await service.retryAction(requests.retryAction.parse(input))
            break
          case 'undoAction':
            value = await service.undoAction(requests.undoAction.parse(input))
            break
          case 'cleanPreview':
            value = await service.cleanPreview(requests.cleanPreview.parse(input))
            break
          case 'cleanStart':
            value = service.cleanStart(requests.cleanStart.parse(input))
            break
          case 'cleanControl':
            value = service.cleanControl(requests.cleanControl.parse(input))
            break
          case 'openLink': {
            const { url } = requests.openLink.parse(input)
            if (new URL(url).protocol !== 'mailto:') await shell.openExternal(url)
            else composer.compose?.(url, activeWindow)
            value = null
            break
          }
        }
        if (
          ['discardDraft', 'checkDraft'].includes(method) &&
          (value as { state?: string })?.state === 'discarded'
        ) {
          composer.discarded((value as { id: string }).id, (value as { accountId: string }).accountId)
        }
        if (ai && ['aiSetKey', 'aiRemoveKey', 'aiProvider', 'aiChatGpt', 'aiChatGptCancel', 'aiKeyScope', 'aiModels', 'aiModel', 'aiReasoning', 'aiCancel'].includes(method)) value = ai.status(windowAccountId)
        // Draft and snippet HTML reaches a window only once the probe window has prepared it.
        value = await passedResult(method, value, input)
        return { ok: true, value: results[method].parse(value) }
      } catch (error) {
        return { ok: false, error: publicError(error) }
      } finally {
        if (taskOwner) taskOwner.mailTasks = Math.max(0, (taskOwner.mailTasks ?? 1) - 1)
      }
    })
  }
  return () => {
    for (const cleanup of [...readerCleanup.values()]) cleanup()
    methods.forEach((method) => ipcMain.removeHandler(`volplane:${method}`))
  }
}
export function validQuoteFrame(frame: WebFrameMain, parent: WebFrameMain, name: string) {
  return (
    !frame.isDestroyed() &&
    !frame.detached &&
    frame.parent?.frameTreeNodeId === parent.frameTreeNodeId &&
    frame.url === 'about:srcdoc' &&
    frame.origin === 'null' &&
    frame.name === name
  )
}
export function registerReaderKeys(window: BrowserWindow, rendererUrl: string) {
  const contents = window.webContents
  // When a G was pressed in a message body: the key after it opens a view (G I, G S…), as in the list.
  let sequenceAt = 0
  const readerKey = (event: Electron.Event, input: Electron.Input) => {
    if (input.type !== 'keyDown' || input.isComposing || !window.isFocused()) return
    const frame = contents.focusedFrame
    // Read the current native focus for each event. Only app-owned, direct,
    // opaque message frames can use this route; main-frame keys keep their DOM path.
    if (
      contents.mainFrame.url !== rendererUrl ||
      !frame ||
      !validQuoteFrame(frame, contents.mainFrame, frame.name) ||
      !isReaderFrameName(frame.name)
    )
      return
    const keys = {
      key: input.key,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift
    }
    if (sequenceAt && Date.now() - sequenceAt < SEQUENCE_TIMEOUT) {
      sequenceAt = 0
      const view = readerSequence(keys)
      if (view) {
        event.preventDefault()
        contents.mainFrame.send('volplane:reader-shortcut', view, false)
        return
      }
    }
    sequenceAt = 0
    if (!input.isAutoRepeat && startsSequence(keys)) {
      sequenceAt = Date.now()
      event.preventDefault()
      return
    }
    const id = readerShortcut(keys)
    // A held key repeats only scrolling; other repeats go to the message as before.
    if (!id || (input.isAutoRepeat && !SCROLL_COMMAND_IDS.includes(id))) return
    event.preventDefault()
    // A held Up stops at the top of the conversation; a fresh press there enters its controls.
    contents.mainFrame.send('volplane:reader-shortcut', id, input.isAutoRepeat)
  }
  contents.on('before-input-event', readerKey)
  return () => {
    contents.removeListener('before-input-event', readerKey)
  }
}
