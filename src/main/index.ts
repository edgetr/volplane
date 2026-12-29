import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  Menu,
  powerMonitor,
  powerSaveBlocker,
  shell,
  dialog,
  nativeTheme
} from 'electron'
import { settleNamed } from './shutdown'
import { mkdir, chmod } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve, isAbsolute, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MailRepository } from '../data/repository'
import { CredentialStore } from './auth/credential-store'
import { migratePreDeveloperIdVaults } from './auth/keychain'
import { GoogleAuth } from './auth/oauth'
import { MailService, aiMail } from './service'
import { Accounts } from './accounts'
import { AccountPhotos } from './account-photos'
import { squarePhoto } from './photo-image'
import { registerIpc, registerReaderKeys, type TrustedWindow } from './ipc'
import { CloseHandshake } from './close'
import { adoptLegacyCache, privateCacheDirectory } from './runtime-data'
import { observeGmailRequests } from './mail/gmail'
import { AppError } from './errors'
import { observeAiRequests } from './ai/errors'
import { AiKeyStore } from './ai/keys'
import { ChatGptAuth } from './auth/chatgpt'
import { AiService } from './ai/service'
import { captureLegacyAiAccount } from './ai/accounts'
import { Desktop } from './desktop'
import { CacheDeclined, openMailCache } from './cache-key'
import { CacheUpkeep } from './storage'
import { prepareUserData, settleUserData, userDataName, windowsUserData, type UserDataPlan } from './user-data'
import { keepAliveWindow, releaseKeeper, themeFrame, windowFrame } from './frame'
import { restoreBadge, startTray, stopTray, windowsBadge } from './tray'
import { zoomStep } from '../shared/settings'
import { closeMeasurer, stopMeasurer, whenMeasureIdle } from './measure'
import { closeProber, probePasses, stopProber } from './probe'
import { spellingGuesses } from './spelling'
import { textMenu } from './text-menu'
import { mailtoFields } from '../shared/drafts'
import { APP_MENU_COMMAND_IDS, HELP_MENU_COMMAND_IDS, commandLabel, type CommandId } from '../shared/commands'
import { createUpdates, Updates } from './updates'
import { CodingAgents } from './agents'
import { AGENT_NAMES } from '../shared/agents'
import { bindingLabel } from '../shared/keys'
import { onWindows, thisDevice } from '../shared/platform'
import { Pacer, macLowPower } from './pace'
import { afterStartup, deferredStart, holdStartup, pinPath, refusedSwitch, refusedVariable, releaseStartup } from './startup'
import { RELEASE } from './auth/google-client'
import { TEST_UPDATE_KEY } from './update-signature'
import { sweepTemporaryAtStart } from './mail/attachments'
import { throttled, ticker } from './ticker'
import type { Status } from '../shared/contracts'

// Before any request: Node reads this variable at each connection, and "0" would have Gmail, Google
// sign-in and AI requests accept any certificate (a setting some machines carry for a proxy, and
// one another program can put in a launch environment). No fuse covers it.
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
// Before anything can start a program (startup.ts says why).
pinPath(process.env)
// Before anything else: Chromium opens a DevTools port only after this script has run, and exiting
// here (synchronous before 'ready') ends Volplane before it does.
const refused = refusedSwitch(RELEASE, (name) => app.commandLine.hasSwitch(name))
const refusedEnv = refusedVariable(RELEASE, process.env)
if (refused || refusedEnv) {
  console.error(refused ? `Volplane does not start with --${refused}.` : `Volplane does not start with ${refusedEnv} set.`)
  app.exit(1)
}
// Anything but a release runs as "Volplane Self-Built": its safeStorage Keychain item is named
// after the app, keeping self-built and development copies apart from an installed release.
app.setName(userDataName(RELEASE))
process.umask(0o077)
const checkout = resolve(__dirname, '../..')
const override = process.env.VOLPLANE_USER_DATA
if (override) {
  if (
    !isAbsolute(override) ||
    resolve(override) === checkout ||
    resolve(override).startsWith(checkout + sep)
  )
    throw new Error('Runtime data must be outside the repository.')
  app.setPath('userData', override)
}
// Anything but a release keeps its own folder, never the installed Volplane's (user-data.ts).
if (!override && !RELEASE) app.setPath('userData', join(app.getPath('appData'), userDataName(false)))
// Windows keeps Volplane's folder in Local AppData, not Roaming (user-data.ts); 1.0's moves there
// once the single-instance lock is held, below.
const roaming = app.getPath('userData'),
  local = !override && process.platform === 'win32' ? windowsUserData(process.env, userDataName(RELEASE)) : null
if (local) app.setPath('userData', local)
// Volplane's pages are its own files: Chromium's HTTP cache has nothing to keep (remote images and
// logos come through main, which keeps them in the mail cache), so it stays small.
app.commandLine.appendSwitch('disk-cache-size', String(1 << 20))
let window: BrowserWindow | null = null
// The window that keeps Volplane running with its windows closed (frame.ts).
let keeper: BrowserWindow | null = null
const windows = new Map<number, TrustedWindow>()
let quitting = false
let quitComplete = false
let draining = false
let shutdownGeneration = 0
let service: MailService | null = null
let accounts: Accounts | null = null
let ai: AiService | null = null
let agents: CodingAgents | null = null
let repo: MailRepository | null = null
let upkeep: CacheUpkeep | null = null
let cleanup: (() => void) | null = null
// Polling, background work and trimming hidden windows follow power and the user (pace.ts).
let pacer: Pacer | null = null
let updates: Updates | null = null
// Shows the main window, opening a new one when it was closed; set once the app is ready.
let showMain: () => void = () => {}
// Restart to update runs the Quit handshake and waits here for its outcome (updates.ts).
let updateQuit: ((closed: boolean) => void) | null = null
const settleUpdateQuit = (closed: boolean) => {
  const settle = updateQuit
  updateQuit = null
  settle?.(closed)
}
let relaunching = false
// Destroys the keeper an update Quit kept, should the install not come (frame.ts).
let keeperRelease: (() => void) | null = null
// How long after the window's first page the first sync and the update check start, so opening the
// cached mail never shares the main process with them.
const STARTUP_DEFER = 1500
const STATUS_EVERY = 150
// Polling, update checks and the held startup work, once STARTUP_DEFER has passed and no Quit is
// under way; a Quit cancelled tries again (startup.ts).
let startDeferred: () => void = () => {}
const startup = deferredStart(() => startDeferred(), () => quitting || draining)
let startupStage = 'ready'
const closer = new CloseHandshake(windows, {
  token: randomUUID,
  destroy: (entry) =>
    setImmediate(() => {
      if (!entry.window.isDestroyed()) entry.window.destroy()
    }),
  settled: () => {
    if (quitting) finishQuit()
  },
  resumed: () => {
    quitting = false
    accounts?.resumeTimers()
    settleUpdateQuit(false)
    startup.attempt()
  },
  discard: ({ window }) =>
    ask(window, {
      message: 'Discard unsaved reply?',
      detail: 'The reply could not be saved as a draft.',
      buttons: ['Keep Editing', 'Discard']
    }),
  stalled: ({ window }, stage) =>
    ask(
      window,
      stage === 'input'
        ? {
            message: "Volplane couldn't save your reply",
            detail:
              "The window stopped responding. Closing it anyway loses the reply text that wasn't saved.",
            buttons: ['Keep Open', 'Close Anyway']
          }
        : {
            message: "Volplane couldn't save your draft",
            detail:
              'The window stopped responding. Closing it anyway loses changes made since the draft was last saved.',
            buttons: ['Keep Open', 'Close Anyway']
          }
    ),
  // Only an untouched local reply draft: nothing the user wrote is in it, and no Gmail call runs.
  discardDraft: async (key) => {
    if (!service) return false
    const owner = accounts?.service(key.accountId) ?? service
    const draft = owner.draft({ accountId: key.accountId, id: key.id })
    if (
      !['reply', 'replyAll', 'forward'].includes(draft.mode) ||
      draft.state !== 'local' ||
      draft.providerDraftId !== null ||
      draft.revision !== key.revision
    )
      return false
    return (await owner.discardDraft(key)).state === 'discarded'
  },
  draining: () => draining
})
// A close question, as a sheet on the window it is about. The first button keeps the window open.
async function ask(
  window: BrowserWindow,
  options: { message: string; detail: string; buttons: [string, string] }
) {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    ...options,
    defaultId: 0,
    cancelId: 0
  })
  return response === 1
}
function finishQuit() {
  if (closer.pending('quit') || draining) {
    if (!draining)
      setTimeout(() => {
        if (!draining && closer.pending())
          console.error(
            `Volplane quit waiting on: ${closer
              .stages()
              .map((stage) => (stage === 'input' ? 'reply input' : 'composer flush'))
              .join(', ')}`
          )
      }, 10000).unref()
    return
  }
  draining = true
  pacer?.stop()
  upkeep?.stop()
  void settleNamed({ mail: accounts?.stop() ?? service?.stop(), ai: ai?.stop(), agents: agents?.stop() }).finally(() => {
    updates?.stop()
    stopTray()
    stopMeasurer()
    stopProber()
    cleanup?.()
    repo?.close()
    quitComplete = true
    if (!updateQuit) {
      releaseKeeper(keeper, null)
      return app.quit()
    }
    // Everything is saved and stopped; the windows go while Squirrel.Mac takes the update, and
    // the keeper stays until it does (frame.ts).
    keeperRelease = releaseKeeper(keeper, autoUpdater)
    for (const { window } of windows.values()) if (!window.isDestroyed()) window.hide()
    settleUpdateQuit(true)
  })
}
// A mailto link followed in Volplane opens a new message with the fields parsed here, in the
// window it was followed in, or in the main window when that is a composer's own window.
function composeMailto(url: string, origin: BrowserWindow) {
  const fields = mailtoFields(url)
  if (!fields) throw new AppError('invalid', 'This email link is not valid.')
  const target = windows.get(origin.webContents.id)?.draftId ? window : origin
  if (quitting || !target || target.isDestroyed()) return
  if (target !== origin) {
    target.show()
    target.focus()
  }
  const originAccount = windows.get(origin.webContents.id)?.accountId
  if (originAccount && accounts?.has(originAccount)) {
    const owner = accounts.service(originAccount)
    void owner.createDraft({ accountId: originAccount, mode: 'new' }).then(draft => {
      const { text, ...headers } = fields
      const updated = { ...draft.fields, ...headers }
      const saved = owner.saveDraft({ accountId: originAccount, id: draft.id, revision: draft.revision, fields: text ? { ...updated, text: updated.text ? text + '\n' + updated.text : text, ...(updated.format === 'rich' ? { html: text.split('\n').map(line => '<p>' + line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>').join('') + updated.html } : {}) } : updated })
      if (!quitting && !target.isDestroyed()) target.webContents.send('volplane:open-account-draft', { accountId: originAccount, id: saved.id })
    }).catch(() => {})
  } else target.webContents.send('volplane:compose', fields)
}
// Which folder this start runs on (user-data.ts): Local, with 1.0's moved in, or Roaming when both
// hold accounts; or a refusal while an older Volplane holds Roaming. A move that failed keeps
// Roaming whole and goes on at the next start.
let plan: UserDataPlan | null = null
const planFolder = (): string | null => {
  if (!local) return null
  try {
    plan = prepareUserData(roaming, local)
  } catch (error) {
    return `Volplane couldn't move its data to ${local}: ${error instanceof Error ? error.message : 'unknown error'}. Your data is still in ${roaming}; open Volplane again to try again.`
  }
  if (plan.note) console.warn(plan.note)
  if (plan.folder !== local) app.setPath('userData', plan.folder)
  return plan.refusal ?? null
}
let refusal: string | null = null
if (!app.requestSingleInstanceLock()) app.quit()
else if ((refusal = planFolder())) {
  // Starting now would open a folder without its data.
  dialog.showErrorBox('Volplane can’t open yet', refusal)
  app.exit(1)
} else {
  app.on('second-instance', () => showMain())
  void app
    .whenReady()
    .then(async () => {
      startupStage = 'directory'
      holdStartup()
      const directory = app.getPath('userData')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await chmod(directory, 0o700)
      // Only a release takes over the cache of the app's Glide days; other builds have their own folder.
      if (RELEASE && !override && !process.env.VOLPLANE_TEST_CACHE_DIRECTORY) {
        startupStage = 'migration'
        await adoptLegacyCache(join(app.getPath('appData'), 'Glide'), directory)
      }
      const cacheDirectory = process.env.VOLPLANE_TEST_CACHE_DIRECTORY
        ? await privateCacheDirectory(process.env.VOLPLANE_TEST_CACHE_DIRECTORY, checkout)
        : directory
      if (process.env.VOLPLANE_TEST_CACHE_DIRECTORY)
        observeGmailRequests((event) =>
          appendFileSync(
            join(cacheDirectory, 'provider-trace.jsonl'),
            JSON.stringify(event) + '\n',
            { mode: 0o600 }
          )
        )
      if (process.env.VOLPLANE_TEST_CACHE_DIRECTORY)
        observeAiRequests(event => appendFileSync(join(cacheDirectory, 'ai-provider-trace.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 }))
      startupStage = 'repository'
      // The key lives beside its cache, so a test cache never touches the real one's.
      let startedOver = false
      repo = await openMailCache(cacheDirectory, join(cacheDirectory, 'mail.sqlite3'), async () =>
        (startedOver = (await dialog.showMessageBox({
          type: 'warning',
          message: `Volplane can't read the mail it keeps on ${thisDevice()}`,
          detail: 'Windows can no longer unlock it, as happens after a Windows password reset. Start Over sets it aside and downloads your mail again; drafts not yet uploaded are lost.',
          buttons: ['Start Over', 'Quit'],
          defaultId: 1,
          cancelId: 1
        })).response === 0))
      const store = new CredentialStore(directory)
      startupStage = 'credentials'
      let legacyError: string | undefined
      try { await store.load() } catch { legacyError = 'The original account credentials could not be unlocked.' }
      const auth = new GoogleAuth(store, (url) => shell.openExternal(url))
      const desktop = new Desktop(repo, (accountId, threadId) => {
        void (async () => {
          if (quitting) return
          if (!window || window.isDestroyed()) await createWindow()
          window!.show()
          window!.focus()
          window!.webContents.send('volplane:open-account-thread', { accountId, id: threadId })
        })().catch(() => {})
      }, undefined, process.platform === 'win32' ? (count) => windowsBadge(count, window) : undefined)
      desktop.closing = () => draining || quitComplete
      const notifiedSync = new Map<string, number>()
      const accountOf = (entry: TrustedWindow) => entry.accountId ?? accounts?.selectedId()
      // Status changes come in bursts (each batch of the background download, each sync step): the
      // windows get the first at once and then at most one every STATUS_EVERY with each account's
      // latest status, and the account list (every account's unread count) and badge are worked
      // out once per send rather than once per change and window.
      const latest = new Map<string, Status>()
      let accountsChanged = false
      const publish = throttled(() => {
        // Quitting closed the cache: nothing is shown any more.
        if (quitComplete || !repo?.open) return
        const statuses = [...latest.values()]
        latest.clear()
        const view = accountsChanged ? accounts!.view() : null
        accountsChanged = false
        for (const entry of windows.values()) {
          if (entry.window.isDestroyed()) continue
          if (view) entry.window.webContents.send('volplane:accounts', view)
          for (const status of statuses)
            if (accountOf(entry) === status.account?.id) entry.window.webContents.send('volplane:status', status)
        }
        if (statuses.length) desktop.badge(statuses[0]!.account!.id)
      }, STATUS_EVERY)
      accounts = new Accounts(repo, directory, store, auth, url => shell.openExternal(url), status => {
        accountsChanged = true
        if (status?.account) latest.set(status.account.id, status)
        publish()
        if (!status?.account) return
        if (status.sync === 'idle' && status.lastSync && status.lastSync !== notifiedSync.get(status.account.id)) {
          notifiedSync.set(status.account.id, status.lastSync)
          try { desktop.synced(status.account.id, status.account.email) } catch { /* OS notifications cannot interrupt sync. */ }
          const accountId = status.account.id
          queueMicrotask(() => {
            if (quitting) return
            ai?.organizeDue(accountId)
            ai?.topicsDue(accountId)
            ai?.autoDraftDue(accountId)
            ai?.deliveriesDue(accountId)
          })
        }
      }, draft => {
        for (const entry of windows.values())
          if (!entry.window.isDestroyed() && accountOf(entry) === draft.accountId)
            entry.window.webContents.send('volplane:draft', draft)
      }, legacyError, new AccountPhotos(repo, squarePhoto))
      await accounts.load()
      captureLegacyAiAccount(repo)
      // A folder moved from Roaming opened: its cache as it was and an account's credentials (or
      // none to unlock). Only then is a copy confirmed, and on a later start Roaming's originals go;
      // a start that couldn't open it keeps them for good, and the copy stays the profile.
      const moved = plan as UserDataPlan | null
      if (moved && cacheDirectory === directory)
        void settleUserData(moved, roaming, !startedOver && accounts.unlocked()).catch((error: unknown) =>
          console.error('Volplane couldn’t finish moving its folder:', error instanceof Error ? error.message : 'unknown error')
        )
      // Bodies the probe window passed in earlier runs are answered from the cache (probe.ts).
      const cache = repo
      probePasses({ passed: (key) => cache.open && cache.probePassed(key), pass: (key) => void (cache.open && cache.saveProbePass(key)) })
      // The compaction of an earlier build's cache, then the daily upkeep (storage.ts).
      upkeep = new CacheUpkeep(repo, () => accounts?.statusChanged())
      upkeep.start()
      // The empty-state service is pinned to an identity that cannot become a real
      // mailbox when selection changes. All connected sessions are registry-owned.
      service = accounts.selectedId() ? accounts.service() : new MailService(repo, store, auth, () => {}, () => {}, {
        accountId: 'setup', configured: () => !!store.client(), canModify: () => false,
        credential: () => null, stale: () => false,
        connect: async () => { throw new AppError('setup', 'Add a mail account first.') },
        disconnect: async () => {}, clear: () => {},
        provider: () => { throw new AppError('setup', 'Add a mail account first.') }
      })
      // A locked/corrupt AI vault must not prevent cached mail or draft recovery.
      let aiStartupError: string | undefined
      try {
        await migratePreDeveloperIdVaults(
          directory,
          repo.setting('keychain-safestorage-v1', (value) => value === true, false),
          () => repo!.saveSetting('keychain-safestorage-v1', true),
          { release: RELEASE }
        )
        const aiStore = new AiKeyStore(directory)
        await aiStore.load()
        // ChatGPT's tokens are their own record; one that can't be read leaves the API keys working.
        let chatgpt: ChatGptAuth | null = new ChatGptAuth(directory, (url) => shell.openExternal(url))
        await chatgpt.load().catch(() => {
          chatgpt = null
        })
        // The own AI keys of accounts removed at startup (Outlook, iCloud and Proton accounts of
        // 0.4.0 to 0.7.x) go too; an ID stays listed until they are gone.
        for (const id of repo.removedAccounts())
          try {
            await chatgpt?.disconnect(id)
            await aiStore.setOwn(id, false)
            repo.forgetRemovedAccount(id)
          } catch {
            /* Tried again at the next start. */
          }
        ai = new AiService(aiStore, repo, () => {
          for (const entry of windows.values())
            if (!entry.window.isDestroyed()) entry.window.webContents.send('volplane:ai-status', ai!.status(accountOf(entry) ?? undefined))
        }, url => shell.openExternal(url), undefined,
        (accountId, requestId) => accounts?.has(accountId) ? accounts.service(accountId).searchMatches(accountId, requestId) : null,
        (accountId, requestId) => accounts?.has(accountId) ? accounts.service(accountId).searchQuery(accountId, requestId) : null,
        aiMail(accountId => accountId && accounts?.has(accountId) ? accounts.service(accountId) : null), undefined, chatgpt)
        // The code page older text files on this computer use; startup never waits for it.
        afterStartup(() => void Desktop.legacyText().then((charset) => ai?.useLegacyText(charset)).catch(() => {}))
      } catch {
        aiStartupError = `The protected AI keys could not be unlocked. Check ${onWindows() ? 'Windows data protection' : 'Keychain'} access and restart Volplane.`
      }
      // The user's coding agents: tasks start only from a Volplane AI card the user approved.
      agents = new CodingAgents(
        repo,
        (view) => {
          for (const { window } of windows.values())
            if (!window.isDestroyed()) window.webContents.send('volplane:agents', view)
        },
        (task) => {
          ai?.agentEnded(task)
          // A task with no project is named by its agent alone.
          const name = `${AGENT_NAMES[task.run.agent]}${task.project ? '' : ' task'}`
          const where = task.project ? ` · ${task.project}` : ''
          const title = task.run.state === 'completed' ? `${name} finished${where}` : task.run.state === 'cancelled' ? `${name} stopped${where}` : `${name} failed${where}`
          const body = (task.run.state === 'completed' ? task.run.summary : task.run.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
          desktop.taskEnded(title, body, () => {
            void (async () => {
              if (quitting) return
              if (!window || window.isDestroyed()) await createWindow()
              window!.show()
              window!.focus()
              if (task.accountId && task.chat) window!.webContents.send('volplane:open-ai-chat', { accountId: task.accountId, id: task.chat })
            })().catch(() => {})
          })
        },
        // Folders of tasks with no project, and the mail's attachments for tasks in a project.
        { tasksFolder: join(directory, 'agent-tasks') }
      )
      ai?.useAgents(agents)
      startupStage = 'service'
      whenMeasureIdle(() => {
        for (const { window } of windows.values())
          if (!window.isDestroyed()) window.webContents.send('volplane:trim-memory')
      })
      const projections = new Map<
        number,
        import('../shared/contracts').Request<'publishCommands'>['commands']
      >()
      const updateHost = {
        sending: () => accounts?.sending() ?? false,
        quit: () =>
          new Promise<boolean>((resolve) => {
            if (quitting || draining) return resolve(false)
            updateQuit = resolve
            app.quit()
          }),
        publish: (status: import('../shared/updates').UpdateStatus) => {
          for (const { window } of windows.values())
            if (!window.isDestroyed()) window.webContents.send('volplane:update', status)
        },
        relaunch: () => {
          if (relaunching) return
          relaunching = true
          keeperRelease?.()
          app.relaunch()
          app.quit()
        }
      }
      updates = await createUpdates({
        packaged: app.isPackaged,
        official: RELEASE || TEST_UPDATE_KEY || !!process.env.VOLPLANE_UPDATE_FEED,
        resources: process.resourcesPath,
        // A release takes no other feed: one on this Mac would let another program choose when the
        // updater runs, and it carries nothing a release needs.
        feed: RELEASE ? undefined : process.env.VOLPLANE_UPDATE_FEED,
        version: app.getVersion(),
        host: updateHost
      }).catch(() => new Updates(null, updateHost, app.getVersion()))
      const sendMenuCommand = (id: string) => {
        const owner = BrowserWindow.getFocusedWindow()
        if (owner && windows.has(owner.webContents.id))
          owner.webContents.send('volplane:menu-command', id)
      }
      // One zoom for every window, kept in settings so it survives a restart.
      const zoom = (direction: 1 | -1 | 0) => {
        const current = desktop.settings()
        const target = zoomStep(current.textScale, direction)
        if (target !== null) desktop.saveSettings({ ...current, textScale: target })
      }
      const zoomItem = (
        label: string,
        accelerator: string,
        direction: 1 | -1 | 0
      ): Electron.MenuItemConstructorOptions => {
        const settings = desktop.settings()
        const next = zoomStep(settings.textScale, direction)
        return {
          label,
          accelerator,
          enabled: next !== null,
          click: () => zoom(direction)
        }
      }
      desktop.settingsChanged = (value) => {
        for (const { window } of windows.values())
          if (!window.isDestroyed()) {
            themeFrame(window, value.theme)
            window.webContents.setZoomFactor(value.textScale / 100)
            window.webContents.send('volplane:settings', value)
          }
        refreshMenu()
      }
      const refreshMenu = () => {
        const focused =
          projections.get(BrowserWindow.getFocusedWindow()?.webContents.id ?? -1) ?? []
        const projected = (id: CommandId) =>
          focused.some((command) => command.id === id && command.enabled)
        Menu.setApplicationMenu(
          Menu.buildFromTemplate([
            {
              label: 'Volplane',
              submenu: [
                { role: 'about' },
                { type: 'separator' },
                {
                  label: 'Settings…',
                  accelerator: 'CmdOrCtrl+,',
                  enabled: projected('settings'),
                  click: () => sendMenuCommand('settings')
                },
                // Check for updates and Restart to update, from the focused window's registry.
                ...APP_MENU_COMMAND_IDS.map((id) => ({
                  label: commandLabel(id),
                  enabled: projected(id),
                  click: () => sendMenuCommand(id)
                })),
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { type: 'separator' },
                { role: 'quit' }
              ]
            },
            {
              label: 'Mail',
              submenu: focused
                .filter(
                  (command) =>
                    !APP_MENU_COMMAND_IDS.includes(command.id as CommandId) &&
                    !HELP_MENU_COMMAND_IDS.includes(command.id as CommandId)
                )
                .map((command) => ({
                  id: command.id,
                  label: command.binding ? `${command.label}\t${bindingLabel(command.binding)}` : command.label,
                  enabled: command.enabled,
                  click: () => sendMenuCommand(command.id)
                }))
            },
            {
              label: 'Edit',
              submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                // AppKit needs an accelerator for Shift-Command-V. Keep it
                // keyboard-only: a menu click has no Shift modifier for the
                // editor to distinguish from a normal plain-text clipboard.
                ...(process.platform === 'darwin'
                  ? [{
                      role: 'pasteAndMatchStyle' as const,
                      accelerator: 'CmdOrCtrl+Shift+V',
                      visible: false,
                      acceleratorWorksWhenHidden: true
                    }]
                  : []),
                // Text in a message body is selected natively; elsewhere the window decides: the
                // focused field's text, or the conversations in the list.
                {
                  label: 'Select All',
                  accelerator: 'CmdOrCtrl+A',
                  click: () => {
                    const owner = BrowserWindow.getFocusedWindow()
                    if (!owner || !windows.has(owner.webContents.id)) return
                    const frame = owner.webContents.focusedFrame
                    if (frame && frame !== owner.webContents.mainFrame) owner.webContents.selectAll()
                    else sendMenuCommand('selectAll')
                  }
                }
              ]
            },
            {
              label: 'View',
              // The same setting as Settings → Appearance → Zoom.
              submenu: [
                zoomItem('Actual Size', 'CmdOrCtrl+0', 0),
                zoomItem('Zoom In', 'CmdOrCtrl+Plus', 1),
                // ⌘= is Zoom In on keyboards where + needs Shift.
                { ...zoomItem('Zoom In', 'CmdOrCtrl+=', 1), visible: false },
                zoomItem('Zoom Out', 'CmdOrCtrl+-', -1),
                { type: 'separator' },
                { role: 'togglefullscreen' }
              ]
            },
            {
              role: 'windowMenu',
              submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                { type: 'separator' },
                // The window closed with Volplane still running opens again from here.
                { label: 'Volplane', accelerator: 'CmdOrCtrl+Shift+0', click: () => showMain() },
                { type: 'separator' },
                { role: 'front' }
              ]
            },
            {
              role: 'help',
              // Keyboard shortcuts and Show the basics again, from the focused window's registry.
              submenu: HELP_MENU_COMMAND_IDS.map((id) => {
                const command = focused.find((value) => value.id === id)
                return {
                  label: command?.binding ? `${command.label}\t${bindingLabel(command.binding)}` : (command?.label ?? commandLabel(id)),
                  enabled: projected(id),
                  click: () => sendMenuCommand(id)
                }
              })
            }
          ])
        )
      }
      refreshMenu()
      // A window following the system theme keeps Windows' caption buttons in its ink.
      nativeTheme.on('updated', () => {
        for (const { window } of windows.values()) themeFrame(window, desktop.settings().theme)
      })
      const createWindow = async (draftId?: string, deferLoad = false, accountId?: string) => {
        if (quitting) throw new Error('Window creation cancelled during shutdown.')
        const created = new BrowserWindow({
          width: draftId ? 820 : 1320,
          height: draftId ? 760 : 860,
          minWidth: draftId ? 620 : 900,
          minHeight: 600,
          title: 'Volplane',
          ...windowFrame(desktop.settings().theme),
          backgroundColor: '#f8f9fb',
          webPreferences: {
            preload: join(__dirname, '../preload/index.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webviewTag: false,
            spellcheck: true,
            zoomFactor: desktop.settings().textScale / 100
          }
        })
        // Renderer menus (inbox rows) cancel the DOM event, so Electron never reports them here.
        // Windows shows no menu bar in Volplane's own title bar, and its accelerators go with it;
        // Ctrl with 0, + (or =) and - zoom as View → Zoom does on macOS.
        if (process.platform === 'win32')
          created.webContents.on('before-input-event', (event, input) => {
            if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return
            const direction = input.key === '0' ? 0 : ['+', '='].includes(input.key) ? 1 : input.key === '-' ? -1 : null
            if (direction === null) return
            event.preventDefault()
            zoom(direction)
          })
        created.webContents.on('context-menu', (_event, params) => {
          if (params.frame !== created.webContents.mainFrame) return
          const contents = created.webContents
          if (!params.isEditable) {
            const items = textMenu(params, {
              ...(process.platform === 'darwin' ? { lookUp: () => contents.showDefinitionForSelection() } : {}),
              copyLink: (url) => clipboard.writeText(url)
            })
            if (items.length) Menu.buildFromTemplate(items).popup({ window: created })
            return
          }
          void (async () => {
            let suggestions = params.dictionarySuggestions
            if (params.misspelledWord && !suggestions.length) {
              // Our own composer text: the paragraph around the caret drives language detection.
              const context = await contents
                .executeJavaScript(
                  `(getSelection()?.anchorNode?.parentElement?.closest('p,div,textarea,li')?.textContent ?? '').slice(0, 500)`
                )
                .catch(() => '')
              suggestions = await spellingGuesses(params.misspelledWord, String(context))
            }
            if (created.isDestroyed()) return
            const items: Electron.MenuItemConstructorOptions[] = suggestions
              .slice(0, 6)
              .map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) }))
            if (params.misspelledWord)
              items.push(
                ...(items.length ? [] : [{ label: 'No guesses', enabled: false }]),
                {
                  label: 'Learn Spelling',
                  click: () =>
                    contents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
                },
                { type: 'separator' }
              )
            items.push(
              { role: 'undo' },
              { role: 'redo' },
              { type: 'separator' },
              { role: 'cut' },
              { role: 'copy' },
              { role: 'paste' },
              { role: 'selectAll' }
            )
            Menu.buildFromTemplate(items).popup({ window: created })
          })()
        })
        const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
        const rendererUrl = new URL(
          devUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href
        ).href
        const rendererDirectory = pathToFileURL(join(__dirname, '../renderer/')).href
        const devSocket = devUrl ? new URL(rendererUrl).origin.replace(/^http/, 'ws') : ''
        const session = created.webContents.session
        session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
        session.setPermissionCheckHandler(() => false)
        session.webRequest.onBeforeRequest((details, callback) => {
          // Node's provider fetches are independent of this renderer session.
          const url = new URL(details.url)
          const local =
            details.url.startsWith(rendererDirectory) ||
            details.url === 'about:blank' ||
            details.url === 'about:srcdoc'
          const dev =
            devUrl && (url.origin === new URL(rendererUrl).origin || url.origin === devSocket)
          callback({ cancel: !local && !dev })
        })
        session.webRequest.onHeadersReceived((details, callback) =>
          callback({
            responseHeaders: {
              ...details.responseHeaders,
              'Content-Security-Policy': [
                "default-src 'self'; script-src 'self'" +
                  (devUrl ? " 'unsafe-inline'" : '') +
                  "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'" +
                  (devUrl ? ` ${devSocket}` : '') +
                  "; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'none'"
              ]
            }
          })
        )
        // Message links (target=_blank in the sandboxed reader) open in the default browser, and
        // mailto links in a new Volplane message.
        created.webContents.setWindowOpenHandler(({ url }) => {
          if (url.length <= 4096 && /^(https?|mailto):/i.test(url))
            try {
              const protocol = new URL(url).protocol
              if (protocol === 'mailto:') composeMailto(url, created)
              else if (['http:', 'https:'].includes(protocol)) void shell.openExternal(url)
            } catch {
              // Malformed link stays blocked.
            }
          return { action: 'deny' }
        })
        created.webContents.on('will-navigate', (event) => event.preventDefault())
        created.webContents.on('will-frame-navigate', (event) => {
          if (!event.isMainFrame) event.preventDefault()
        })
        created.webContents.on('will-attach-webview', (event) => event.preventDefault())
        created.on('focus', refreshMenu)
        for (const event of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur'] as const)
          created.on(event as 'show', () => pacer?.windowsChanged())
        const contentsId = created.webContents.id
        const actualUrl = new URL(rendererUrl)
        if (draftId) {
          if (!accountId || !accounts?.has(accountId)) throw new AppError('invalid', 'This draft account is unavailable.')
          actualUrl.searchParams.set('draft', draftId)
          actualUrl.searchParams.set('account', accountId)
        } else if (desktop.settings().sidebar) {
          // The window's first frame draws the navigation at the width its setting keeps, before
          // the renderer has read the settings (which would push the mail aside a moment later).
          actualUrl.searchParams.set('nav', 'open')
        }
        const trustedUrl = actualUrl.href
        windows.set(contentsId, {
          window: created,
          rendererUrl: trustedUrl,
          draftId,
          accountId: draftId ? accountId : undefined,
          composerAccountId: draftId ? accountId : undefined,
          composerId: draftId
        })
        const stopReader = registerReaderKeys(created, trustedUrl)
        created.webContents.on('did-finish-load', () => {
          const entry = windows.get(contentsId)
          if (entry) closer.loaded(entry)
          created.webContents.setZoomFactor(desktop.settings().textScale / 100)
        })
        if (!draftId) {
          window = created
          restoreBadge(created)
        }
        // Typed reply text and an open composer are saved before the window goes (close.ts).
        created.on('close', (event) => {
          if (quitComplete) return
          const entry = windows.get(contentsId)
          if (entry && closer.holds(entry)) {
            event.preventDefault()
            if (!quitting && !closer.has(contentsId)) closer.request(entry, 'window')
          }
        })
        created.webContents.on('render-process-gone', () => {
          const entry = windows.get(contentsId)
          if (entry) closer.gone(entry)
        })
        created.on('closed', () => {
          stopReader()
          windows.delete(contentsId)
          projections.delete(contentsId)
          closer.closed(contentsId)
          if (window === created) {
            window = null
            closeMeasurer()
            closeProber()
          }
          if (quitting) finishQuit()
          else refreshMenu()
          pacer?.windowsChanged()
        })
        if (!deferLoad) await created.loadURL(trustedUrl)
        return created
      }
      startupStage = 'window'
      await createWindow(undefined, true)
      const primary = window!
      // Keeps Volplane running with its windows closed (frame.ts): it loads nothing, runs no script
      // and is not a trusted window, so it has no bridge.
      keeper = keepAliveWindow()
      startupStage = 'ipc'
      cleanup = registerIpc(
        primary,
        windows.get(primary.webContents.id)!.rendererUrl,
        service!,
        windows,
        {
          popout: async (id, accountId) => {
            const existing = [...windows.values()].find((entry) => entry.draftId === id && entry.accountId === accountId)
            if (existing) {
              existing.window.show()
              existing.window.focus()
              return
            }
            await createWindow(id, false, accountId)
          },
          popin: async (id, origin, accountId) => {
            if (!accountId) throw new AppError('invalid', 'This draft account is unavailable.')
            const generation = shutdownGeneration
            if (
              window &&
              windows.get(window.webContents.id)?.composerId &&
              (windows.get(window.webContents.id)?.composerId !== id || windows.get(window.webContents.id)?.composerAccountId !== accountId)
            )
              throw new AppError('busy', 'Close the other composer before popping this draft in.')
            if (!window) await createWindow()
            if (quitting || generation !== shutdownGeneration)
              throw new AppError(
                'cancelled',
                'Pop in cancelled during shutdown. Your draft is preserved.'
              )
            const primaryOwner = windows.get(window!.webContents.id)!
            if (primaryOwner.composerId && (primaryOwner.composerId !== id || primaryOwner.composerAccountId !== accountId))
              throw new AppError('busy', 'Close the other composer before popping this draft in.')
            window!.show()
            window!.focus()
            if (accounts?.selectedId() === accountId) {
              primaryOwner.composerId = id
              primaryOwner.composerAccountId = accountId
            }
            window!.webContents.send('volplane:open-account-draft', { accountId, id })
            if (windows.get(origin.webContents.id)?.draftId === id && windows.get(origin.webContents.id)?.accountId === accountId)
              setImmediate(() => origin.destroy())
          },
          discarded: (id, accountId) => closer.discarded(id, accountId),
          compose: composeMailto
        },
        {
          isQuitting: () => quitting,
          generation: () => shutdownGeneration,
          ack: (owner, token) => closer.ack(owner, token),
          cancel: (owner, token) => closer.cancel(owner, token),
          flushed: (owner, token, unsaved) => closer.flushed(owner, token, unsaved),
          dropped: (owner, token, unsaved, drafts) => closer.dropped(owner, token, unsaved, drafts),
          collecting: (owner) => closer.collecting(owner)
        },
        (origin, input) => {
          projections.set(origin.webContents.id, input.commands)
          if (origin.isFocused()) refreshMenu()
        },
        ai ?? undefined,
        aiStartupError,
        desktop,
        updates,
        accounts,
        agents ?? undefined
      )
      startupStage = 'navigation'
      // A window closed before its first page finished loading ends nothing: Volplane keeps running.
      let primaryClosing = false
      primary.once('close', () => {
        primaryClosing = true
      })
      await primary.loadURL(windows.get(primary.webContents.id)!.rendererUrl).catch((error: unknown) => {
        if (!primaryClosing && !primary.isDestroyed()) throw error
      })
      // A Quit that went past saving meanwhile: nothing more starts (the tray, polling).
      if (draining || quitComplete) return
      startupStage = 'poll'
      // Mail syncs, and new mail notifies, with the windows closed too, more often while the user
      // is here and less while away (pace.ts). The first sync and the update check wait until the
      // window has shown the cached mail.
      pacer = new Pacer({
        power: powerMonitor,
        app,
        windows: () => [...windows.values()].map(({ window }) => window).filter((window) => !window.isDestroyed()),
        poll: () => {
          if (!quitting) accounts?.poll()
        },
        // A hidden window gives back what its renderer caches (preload: webFrame.clearCache).
        trim: () => {
          for (const { window } of windows.values())
            if (!window.isDestroyed()) window.webContents.send('volplane:trim-memory')
        },
        ...(process.platform === 'darwin' ? { lowPower: macLowPower } : {})
      })
      startDeferred = () => {
        // Waking, unlocking and switching to Volplane bring a quiet update check forward.
        updates?.start({ power: powerMonitor, app })
        pacer?.start()
        releaseStartup()
        void sweepTemporaryAtStart()
      }
      const deferred = setTimeout(() => startup.due(), STARTUP_DEFER)
      deferred.unref()
      // App Nap can stall the main-process timer while Volplane is hidden, which would turn a due
      // reminder or send-later into Overdue. Opt out only while a deadline is within the hour. The
      // blocker is the one Electron has for it, and it also keeps the computer from idle sleep for
      // that hour (the screen may still turn off), on Windows too, so the timer runs when due.
      let napBlocker: number | null = null
      ticker.every(5000, () => {
        if (draining) return
        let soon = false
        try {
          soon = !!repo?.accounts().some(account => repo!
            .schedules(account.id)
            .some((value) => ['pending', 'checking', 'queued'].includes(value.state) && value.dueAt !== null && value.dueAt - Date.now() < 3600000))
        } catch {
          /* The cache is closing or unavailable; no deadline can run either. */
        }
        if (soon && napBlocker === null) napBlocker = powerSaveBlocker.start('prevent-app-suspension')
        else if (!soon && napBlocker !== null) {
          powerSaveBlocker.stop(napBlocker)
          napBlocker = null
        }
      })
      powerMonitor.on('suspend', () => accounts?.suspendTimers())
      // Not during a Quit, which paused them itself and resumes them if it is cancelled: a wake
      // then would start send countdowns and a poll while the app shuts down.
      powerMonitor.on('resume', () => {
        if (!quitting) accounts?.resumeTimers()
      })
      showMain = () => {
        if (quitting) return
        if (window && !window.isDestroyed()) {
          window.show()
          window.focus()
        } else void createWindow().catch(() => {})
      }
      app.on('activate', () => {
        if (!window) showMain()
      })
      startTray(() => showMain())
    })
    .catch((error: unknown) => {
      const failure = error as { name?: unknown; code?: unknown }
      const name =
        typeof failure?.name === 'string' && /^[A-Za-z]+Error$/.test(failure.name)
          ? failure.name
          : 'Error'
      const code =
        typeof failure?.code === 'string' && /^[A-Z0-9_]+$/.test(failure.code)
          ? failure.code
          : 'unknown'
      console.error(
        `Volplane startup stage=${startupStage} name=${name} code=${code} closing=${quitting || quitComplete}`
      )
      // Closing during initial navigation may reject loadURL after shutdown began.
      if (quitting || quitComplete) return
      if (error instanceof CacheDeclined) return app.quit()
      // Startup errors intentionally omit decrypted credentials, mail and local paths.
      console.error('Volplane could not initialize its local cache or protected credentials.')
      dialog.showErrorBox(
        'Volplane could not start',
        `The local cache or protected mail credentials could not be opened. Check ${onWindows() ? 'Windows data protection' : 'macOS Keychain'} access, free disk space and file permissions, then restart Volplane. No credentials were stored in plaintext.`
      )
      app.quit()
    })
  app.on('before-quit', (event) => {
    if (quitComplete) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    try {
      accounts?.suspendTimers()
    } catch {
      quitting = false
      accounts?.resumeTimers()
      settleUpdateQuit(false)
      startup.attempt()
      dialog.showErrorBox(
        'Volplane could not close',
        'Pending sends are paused because local storage could not be updated. Undo them in Outbox after storage is available, then close Volplane again.'
      )
      return
    }
    shutdownGeneration++
    for (const entry of windows.values()) if (closer.holds(entry)) closer.request(entry, 'quit')
    finishQuit()
  })
  // Closing the last window leaves Volplane running, as Mail does: the invisible window made at
  // startup stays, so sync, notifications, timers and sends carry on, and the Dock icon, a
  // notification or opening the app again brings the window back. Every window closing, that one
  // included, only happens when something closes them all: SIGTERM, or Squirrel.Mac relaunching
  // into an update. Their quit follows.
  app.on('window-all-closed', () => app.quit())
}
