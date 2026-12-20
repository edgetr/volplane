import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { Result, Status } from '../shared/contracts'
import type { AccountsView } from '../shared/accounts'
import type { UpdateStatus } from '../shared/updates'
import { ZOOM_STEPS, type Settings } from '../shared/settings'
import { AccountsSettings } from './AccountQuickSettings'
import { AiProviderSettings } from './AiProvider'
import { WritingPreferences, type Ai } from './Ai'
import { WorkflowSettings } from './WorkflowSettings'
import { AutomationSettings, SortInboxSetting } from './AutomationSettings'
import { NoiseLearning } from './NoiseLearning'
import { AutoDraftSettings, FileAccessSettings, PeopleMemorySettings } from './AiAssist'
import { CodingAgentsSettings } from './Agents'
import { CloseIcon } from './icons'
import { Indicator } from './motion'
import {
  FILEVAULT_OFF,
  OpenFileVault,
  Segmented,
  SelectMenu,
  mailDate,
  tip,
  useFileVault
} from './ui'
import { updateButton, updateResult, type UpdateActions } from './Update'
import { WritingStyleSettings } from './WritingStyle'
import { onWindows, systemName } from '../shared/platform'

const synced = (instant: number) => mailDate(instant, true)

// What a new user decides is on the first five pages; everything else waits under Advanced, in
// groups closed until opened. Mail holds what shapes everyday mail: signatures, snippets, splits.
const sections = ['Account', 'Appearance', 'Notifications', 'Mail', 'AI', 'Advanced'] as const
type Section = (typeof sections)[number]
const MAIL_GROUPS = ['Signatures', 'Snippets', 'Splits'] as const
const ADVANCED_GROUPS = ['Sorting and cleanup', 'AI provider', 'Writing', 'Files', 'Coding agents'] as const
type Group = (typeof MAIL_GROUPS)[number] | (typeof ADVANCED_GROUPS)[number]
type Identity = Result<'identities'>[number]

// Controls where Left already means something: caret movement, sliders, radio groups, menus and
// lists. Segmented controls are plain buttons, so Left leaves them.
const ownsLeft = (element: Element) =>
  (element instanceof HTMLInputElement &&
    !['checkbox', 'button', 'submit', 'reset'].includes(element.type)) ||
  !!element.closest(
    'textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="radiogroup"], [role="radio"], [role="tablist"], [role="menu"], [role="listbox"], [role="combobox"], [role="textbox"]'
  )
// The first control of the section page, past the heading's Close button.
const firstControl = (body: HTMLElement | null) =>
  [
    ...(body?.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, summary, a[href], [contenteditable="true"], [tabindex]'
    ) ?? [])
  ].find(
    (element) =>
      !element.closest('.dialog-heading') && !element.matches(':disabled') && element.tabIndex >= 0
  )

export function SettingsContent({
  title,
  status,
  busy,
  perform,
  settings,
  update,
  ai,
  workflow,
  workflowAccountId,
  reloadWorkflow,
  updates = null,
  updateActions,
  accounts = null,
  onSwitchAccount,
  onAccountsChanged,
  onAddAccount,
  onRemoveAccount,
  onStyleStudio,
  initialSection = 'Account',
  initialGroup = null
}: {
  title: string
  status: Status
  busy: boolean
  perform: (action: () => Promise<unknown>) => Promise<void>
  settings: Settings
  update: (value: Settings) => void
  ai: Ai
  workflow: Result<'workflow'> | null
  workflowAccountId?: string | null
  reloadWorkflow: () => Promise<void>
  updates?: UpdateStatus | null
  updateActions?: UpdateActions
  // Every account, managed in the Account section. Choosing one puts it on screen and keeps
  // Settings open.
  accounts?: AccountsView | null
  onSwitchAccount?: (id: string) => Promise<void>
  onAccountsChanged?: () => Promise<void>
  onAddAccount?: (replaceAccountId?: string) => void
  // Removes an account (the window brings the next one on screen when it was on screen).
  onRemoveAccount?: (id: string) => Promise<void>
  // Opens the writing style studio for an account (another one is put on screen first).
  onStyleStudio?: (accountId: string) => void
  initialSection?: Section
  initialGroup?: Group | null
}) {
  const [section, setSection] = useState<Section>(initialSection)
  const [group, setGroup] = useState<Group | null>(initialGroup)
  // The sending addresses of the account they were read for; another account's are never shown
  // while its own are on their way.
  const [read, setIdentities] = useState<{ accountId: string; value: Identity[] } | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const accountId = status.account?.id
  const identities = read && read.accountId === accountId ? read.value : []
  // Workflow results have no account field. Only a snapshot with an explicit owner can be
  // used directly; callers without that ownership metadata get an account-qualified read.
  const [workflowFallback, setWorkflowFallback] = useState<{
    accountId: string
    value: Result<'workflow'> | null
    error: string
  } | null>(null)
  useEffect(() => {
    if (!accountId || (section !== 'AI' && section !== 'Advanced' && section !== 'Mail') || workflowAccountId === accountId) return
    let active = true
    const load = async () => {
      const value = await window.volplane.workflow({ accountId })
      if (active) setWorkflowFallback({ accountId, value, error: '' })
    }
    void load().catch((error: unknown) => {
      if (active)
        setWorkflowFallback((previous) => ({
          accountId,
          value: previous?.accountId === accountId ? previous.value : null,
          error:
            error instanceof Error ? error.message : 'Could not load mail organization. Try again.'
        }))
    })
    return () => {
      active = false
    }
  }, [accountId, workflowAccountId, workflow, section])
  const fallback = workflowFallback?.accountId === accountId ? workflowFallback : null
  const accountWorkflow = workflowAccountId === accountId ? workflow : (fallback?.value ?? null)
  useEffect(() => {
    if (!accountId || section !== 'Account') return
    let active = true
    void window.volplane
      .identities({ accountId })
      .then((value) => {
        if (active) setIdentities({ accountId, value })
      })
      .catch(() => {
        if (active) setIdentities({ accountId, value: [] })
      })
    return () => {
      active = false
    }
  }, [accountId, section])
  const connected = !!status.account && status.connection === 'connected'
  // An account that needs Google sign-in has a Reconnect button in its own row (Add account is the
  // one way to add another); a connected account reconnects through Enable mail actions when its
  // grant is read-only.
  const fileVault = useFileVault(section === 'Account')
  const accountState = connected
    ? !status.canModify
      ? 'Read-only access'
      : status.lastSync
        ? `Synced ${synced(status.lastSync)}`
        : ''
    : status.connection === 'connecting'
      ? 'Connecting…'
      : status.connection === 'expired'
        ? 'Session expired'
        : status.connection === 'error'
          ? // A failed reconnect keeps the stored grant and cached mailbox.
            status.lastSync
            ? `Synced ${synced(status.lastSync)}`
            : ''
          : 'Not connected'
  const available = sections
  const updateAction = updates?.enabled ? updateButton(updates, updateActions) : null
  const [testing, setTesting] = useState(false)
  const [tested, setTested] = useState<string | null>(null)
  const toggle = (
    label: string,
    key: 'notifications' | 'badge' | 'openAtLogin'
  ) => (
    <label className="setting-row">
      {label}
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={settings[key]}
        onChange={(event) => update({ ...settings, [key]: event.target.checked })}
      />
    </label>
  )
  // One group of Mail or Advanced, rendered only while it is open.
  const groupBody = (value: Group) => {
    switch (value) {
      case 'Sorting and cleanup':
        return (
          <>
            {fallback?.error && workflowAccountId !== accountId && (
              <p className="setting-note" role="alert">
                {fallback.error}
              </p>
            )}
            {accountId && accountWorkflow && (
              <AutomationSettings
                key={`automation:${accountId}`}
                ai={ai}
                state={accountWorkflow.state}
                accountId={accountId}
                onChange={() => void reloadWorkflow()}
              />
            )}
            {accountId && (
              <NoiseLearning accountId={accountId} state={accountWorkflow?.state ?? null} onChange={reloadWorkflow} />
            )}
          </>
        )
      case 'AI provider':
        return <AiProviderSettings status={ai.status} onChange={ai.setStatus} part="advanced" />
      case 'Writing':
        return (
          <>
            {accountId && onStyleStudio && <WritingStyleSettings ai={ai} accountId={accountId} onOpen={onStyleStudio} />}
            {accountId && <WritingPreferences key={`writing:${accountId}`} accountId={accountId} />}
            {accountId && <PeopleMemorySettings key={`people:${accountId}`} accountId={accountId} />}
            {accountId && <AutoDraftSettings key={`drafts:${accountId}`} ai={ai} accountId={accountId} part="lists" />}
          </>
        )
      case 'Files':
        return <FileAccessSettings />
      case 'Coding agents':
        return <CodingAgentsSettings />
      case 'Splits':
      case 'Snippets':
      case 'Signatures':
        return status.account && workflow ? (
          <WorkflowSettings
            key={value}
            section={value === 'Splits' ? 'splits' : value === 'Snippets' ? 'snippets' : 'signatures'}
            accountId={status.account.id}
            accountEmail={status.account.email}
            data={workflow}
            onChange={reloadWorkflow}
          />
        ) : (
          <p className="setting-note">Connect an account first.</p>
        )
    }
  }
  return (
    <>
      <nav className="settings-nav" aria-label="Settings sections" ref={navRef}>
        <Indicator className="settings-indicator" axis="y" watch={section} />
        <Dialog.Title>{title}</Dialog.Title>
        {available.map((value, index) => (
          <button
            key={value}
            className={section === value ? 'active' : ''}
            aria-current={section === value ? 'page' : undefined}
            // Like a macOS sidebar: one tab stop, Up and Down select as they move, Right enters
            // the page.
            tabIndex={section === value ? 0 : -1}
            onClick={() => setSection(value)}
            onKeyDown={(event) => {
              if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const step = event.key === 'ArrowDown' ? 1 : -1
                const next = available[index + step]
                if (!next) return
                setSection(next)
                const buttons = navRef.current?.querySelectorAll<HTMLElement>(':scope > button')
                buttons?.[index + step]?.focus()
              } else if (event.key === 'ArrowRight') {
                event.preventDefault()
                firstControl(bodyRef.current)?.focus()
              }
            }}
          >
            {value}
          </button>
        ))}
      </nav>
      <div
        className="settings-body"
        ref={bodyRef}
        onKeyDown={(event) => {
          const target = event.target as Element
          if (
            event.key !== 'ArrowLeft' ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            // Menus opened from the page are portaled outside it.
            !event.currentTarget.contains(target) ||
            ownsLeft(target)
          )
            return
          event.preventDefault()
          navRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus()
        }}
      >
        <div className="dialog-heading">
          <h3>{section}</h3>
          <Dialog.Close
            className="icon-button"
            aria-label="Close settings"
            {...tip('Close settings', 'Esc')}
          >
            <CloseIcon />
          </Dialog.Close>
        </div>
        {section === 'Account' && (
          <section className="settings-section">
            {accounts && onSwitchAccount && onAccountsChanged && (
              <AccountsSettings
                accounts={accounts}
                activeAccountId={accountId ?? null}
                onSwitch={onSwitchAccount}
                onChanged={onAccountsChanged}
                onAdd={onAddAccount}
                onRemove={onRemoveAccount}
                onReconnect={() => perform(() => window.volplane.connect({}))}
                state={status.connection === 'expired' ? '' : accountState}
                disabled={busy}
              />
            )}
            {connected &&
              identities.some(
                (identity) => identity.email.toLowerCase() !== status.account?.email.toLowerCase()
              ) && (
                <div className="identity-list" aria-label="Sending addresses">
                  {identities.map((identity) => (
                    <div className="setting-row" key={identity.email}>
                      <div>
                        <strong>{identity.email}</strong>
                        {identity.name && <span>{identity.name}</span>}
                      </div>
                      {identity.primary && <span className="chip">Primary</span>}
                    </div>
                  ))}
                </div>
              )}
            {!!status.skipped && (
              <p className="setting-note" role="status">
                {status.skipped === 1 ? '1 conversation' : `${status.skipped} conversations`}{' '}
                couldn’t be read from the mail server and will be retried.
              </p>
            )}
            {fileVault === 'off' && (
              <div className="setting-row">
                <p className="setting-note">{FILEVAULT_OFF}</p>
                <div className="button-row">
                  <OpenFileVault />
                </div>
              </div>
            )}
            {((connected && !status.canModify) || status.connection === 'connecting') && (
              <div className="button-row">
                {connected && !status.canModify && (
                  <button
                    disabled={busy}
                    onClick={() => void perform(() => window.volplane.connect({}))}
                  >
                    Enable mail actions
                  </button>
                )}
                {status.connection === 'connecting' && (
                  <button onClick={() => void perform(() => window.volplane.cancel({}))}>
                    Cancel sign-in
                  </button>
                )}
              </div>
            )}
            {updates && (
              <div className="setting-row">
                <div>
                  <strong>Volplane {updates.current}</strong>
                  {updates.enabled && updateResult(updates) && (
                    <span role="status">{updateResult(updates)}</span>
                  )}
                </div>
                {updateAction && (
                  <div className="button-row">
                    <button
                      disabled={!updateAction.run}
                      onClick={() => void updateAction.run?.().catch(() => {})}
                    >
                      {updateAction.label}
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
        {section === 'Appearance' && (
          <section className="settings-section">
            <div className="setting-row">
              <span>Theme</span>
              <Segmented
                label="Theme"
                value={settings.theme}
                options={[
                  ['light', 'Light'],
                  ['dark', 'Dark'],
                  ['system', `Match ${systemName()}`]
                ]}
                onChange={(theme) => update({ ...settings, theme })}
              />
            </div>
            <div className="setting-row">
              <span>Density</span>
              <Segmented
                label="Density"
                value={settings.density}
                options={[
                  ['compact', 'Compact'],
                  ['comfortable', 'Comfortable']
                ]}
                onChange={(density) => update({ ...settings, density })}
              />
            </div>
            <div className="setting-row">
              <span>Zoom</span>
              <Segmented
                label="Zoom"
                value={settings.textScale}
                options={ZOOM_STEPS.map((scale) => [scale, `${scale}%`] as const)}
                onChange={(textScale) => update({ ...settings, textScale })}
              />
            </div>
            {toggle('Open at login', 'openAtLogin')}
          </section>
        )}
        {section === 'Notifications' && (
          <section className="settings-section">
            {toggle('Notifications', 'notifications')}
            <div className="setting-row">
              <span>Preview</span>
              <SelectMenu
                label="Preview"
                value={settings.notificationPreview}
                disabled={!settings.notifications}
                options={[
                  ['sender', 'Sender and subject'],
                  ['full', 'Full'],
                  ['hidden', 'Hidden']
                ]}
                onChange={(notificationPreview) => update({ ...settings, notificationPreview })}
              />
            </div>
            {toggle(onWindows() ? 'Taskbar badge' : 'Dock badge', 'badge')}
            <div className="setting-row test-row button-row">
              <button
                type="button"
                disabled={!settings.notifications || testing}
                onClick={() => {
                  setTesting(true)
                  void window.volplane
                    .testNotification({})
                    .then((value) => setTested(value.shown ? 'Shown' : value.error))
                    .catch(() => setTested('Could not send a test notification.'))
                    .finally(() => setTesting(false))
                }}
              >
                Send test notification
              </button>
              {tested && <span className="setting-note">{tested}</span>}
            </div>
          </section>
        )}
        {section === 'AI' && (
          <>
            <AiProviderSettings status={ai.status} onChange={ai.setStatus} />
            {fallback?.error && workflowAccountId !== accountId && (
              <p className="setting-note" role="alert">
                {fallback.error}
              </p>
            )}
            {accountId && accountWorkflow && status.account && (
              <SortInboxSetting
                key={`sorting:${accountId}`}
                ai={ai}
                state={accountWorkflow.state}
                accountId={accountId}
                email={status.account.email}
                onChange={() => void reloadWorkflow()}
              />
            )}
            {accountId && <AutoDraftSettings key={`drafts:${accountId}`} ai={ai} accountId={accountId} part="switch" />}
          </>
        )}
        {(section === 'Mail' || section === 'Advanced') && (
          <div className="settings-groups">
            {(section === 'Mail' ? MAIL_GROUPS : ADVANCED_GROUPS).map((value) => (
              <details
                key={value}
                className="settings-group"
                open={group === value}
                onToggle={(event) => {
                  const open = event.currentTarget.open
                  setGroup((current) => (open ? value : current === value ? null : current))
                }}
              >
                <summary>{value}</summary>
                {group === value && groupBody(value)}
              </details>
            ))}
          </div>
        )}
      </div>
    </>
  )
}
