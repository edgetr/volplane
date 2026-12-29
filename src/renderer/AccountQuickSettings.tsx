import { useEffect, useRef, useState } from 'react'
import { accountTitle, type AccountRemoval, type AccountsView } from '../shared/accounts'
import { thisDevice } from '../shared/platform'
import { AllInboxesIcon, ChevronDownIcon, MoreIcon } from './icons'
import {
  compactCount,
  errorMessage,
  exactCount,
  googleAccess,
  Kbd,
  Menu,
  MenuItem,
  MenuSeparator,
  useMenuClose
} from './ui'

type Props = {
  accounts: AccountsView | null
  activeAccountId: string | null
  // All inboxes is on screen: the menu marks it, and the trigger names it.
  allInboxes?: boolean
  onSwitch: (id: string) => Promise<void>
  // Clean start for the account on screen (Archive everything before a date…).
  onCleanStart?: () => void
  // In the collapsed navigation: the account's mark alone, named on hover.
  compact?: boolean
  // The keys the menu shows: each account's, by its place in the menu.
  bindings?: { account: (n: number) => string }
}

type Item = AccountsView['accounts'][number]

// Each account keeps one calm colour, by its place in the account list, wherever it is marked:
// the menu, the navigation and its rows in All inboxes.
export const ACCOUNT_HUES = 6
export const accountHue = (accounts: AccountsView | null, id: string) =>
  Math.max(0, accounts?.accounts.findIndex((item) => item.account.id === id) ?? 0) % ACCOUNT_HUES
// The account's photo (Google's, or the one the user chose) when it has one, else its letter.
export function AccountMark({ title, hue, size = 'small', photo }: { title: string; hue: number; size?: 'small' | 'medium'; photo?: string | null }) {
  const [broken, setBroken] = useState<string | null>(null)
  const shown = photo && photo !== broken ? photo : null
  return (
    <span className={`account-mark ${size}${shown ? ' photo' : ''}`} data-hue={hue} aria-hidden="true">
      {shown ? <img src={shown} alt="" draggable={false} onError={() => setBroken(shown)} /> : title.trim().charAt(0).toUpperCase() || '?'}
    </span>
  )
}

// One account in the menu: choosing it switches to it at once.
function AccountRow({ item, hue, active, busy, binding, onSwitch }: {
  item: Item
  hue: number
  active: boolean
  busy: boolean
  binding: string
  onSwitch: () => void
}) {
  const close = useMenuClose()
  const { account, unread, connection } = item
  const title = accountTitle(account)
  const warning = connection === 'expired'
    ? 'Reconnect needed'
    : connection === 'error'
      ? 'Could not connect'
      : null
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={active}
      disabled={busy}
      className="account-menu-row"
      onClick={() => {
        close()
        if (!active) onSwitch()
      }}
    >
      <AccountMark title={title} hue={hue} size="medium" photo={item.photo} />
      <span className="account-menu-name">
        <strong>{title}</strong>
        {title !== account.email && <span>{account.email}</span>}
        {warning && <span>{warning}</span>}
      </span>
      {!!unread && (
        <span className="account-menu-unread" title={exactCount(unread)}>
          {compactCount(unread)}
        </span>
      )}
      <Kbd binding={binding} />
    </button>
  )
}

// The account picker opens a menu: each account with its unread count and its key; one click
// switches. It is the one way to switch: All inboxes is the navigation's, and adding, labelling and
// removing accounts are Settings → Account's (AccountsSettings). Selection reads the existing
// account sessions; nothing here starts inference.
export function AccountQuickSettings({ accounts, activeAccountId, allInboxes = false, onSwitch, onCleanStart, compact = false, bindings }: Props) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const activeItem = accounts?.accounts.find((item) => item.account.id === activeAccountId)
  const active = activeItem?.account
  const title = active ? accountTitle(active) : 'Accounts'
  const address = active && title !== active.email ? active.email : null
  const items = accounts?.accounts ?? []
  const several = items.length > 1
  const showAll = allInboxes && several
  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try { await action() } catch (cause) { setError(errorMessage(cause)) }
    finally { busyRef.current = false; setBusy(false) }
  }
  // The menu is drawn over the window (`portal`): the navigation it opens from clips what is wider
  // than itself, and the menu is.
  return (
    <>
    <span className="account-menu-anchor">
    <Menu
      label="Accounts"
      triggerClassName={compact ? 'account-picker compact' : 'account-picker'}
      triggerLabel={showAll ? 'Account: All inboxes' : address ? `Account: ${title} (${address})` : active ? `Account: ${title}` : title}
      panelClassName="account-menu"
      align="start"
      portal
      {...(compact ? { triggerTip: showAll ? 'All inboxes' : address ? `${title}\n${address}` : title } : {})}
      trigger={
        showAll ? (
          compact ? (
            <span className="account-mark medium all" aria-hidden="true"><AllInboxesIcon size={15} /></span>
          ) : <>
            <span className="account-mark medium all" aria-hidden="true"><AllInboxesIcon size={15} /></span>
            <span className="account-identity"><strong>All inboxes</strong></span>
            <ChevronDownIcon size={12} />
          </>
        ) : compact ? (
          <AccountMark title={active ? title : '?'} hue={active ? accountHue(accounts, active.id) : 0} size="medium" photo={activeItem?.photo} />
        ) : <>
          {active && <AccountMark title={title} hue={accountHue(accounts, active.id)} size="medium" photo={activeItem?.photo} />}
          <span className="account-identity">
            <strong title={title}>{title}</strong>
            {address && <span>{address}</span>}
          </span>
          <ChevronDownIcon size={12} />
        </>
      }
    >
      {items.map((item, index) => (
        <AccountRow
          key={item.account.id}
          item={item}
          hue={index % ACCOUNT_HUES}
          active={!showAll && item.account.id === activeAccountId}
          busy={busy}
          binding={several && index < 9 ? (bindings?.account(index + 1) ?? '') : ''}
          onSwitch={() => void run(() => onSwitch(item.account.id))}
        />
      ))}
      {onCleanStart && !showAll && (
        <>
          <MenuSeparator />
          <MenuItem onSelect={onCleanStart}>Archive everything before a date…</MenuItem>
        </>
      )}
    </Menu>
    </span>
    {error && <span className="account-menu-error" role="alert">{error}</span>}
    </>
  )
}

// What removing an account would lose that only this computer holds, in one sentence; empty when
// nothing is.
function lossLine(loss: AccountRemoval) {
  const many = (n: number, one: string, other = `${one}s`) => `${n} ${n === 1 ? one : other}`
  const parts = [
    ...(loss.scheduled ? [many(loss.scheduled, 'scheduled send')] : []),
    ...(loss.outbox ? [`${many(loss.outbox, 'send')} in the Outbox`] : []),
    ...(loss.drafts ? [`${many(loss.drafts, 'draft')} not uploaded`] : []),
    ...(loss.clean ? ['an unfinished archive run'] : [])
  ]
  if (!parts.length) return ''
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join('')
  return ` ${list.charAt(0).toUpperCase()}${list.slice(1)} will be lost.`
}

// Settings → Account: every account with its photo (Choose photo… on the mark), a Reconnect button
// only while the account needs it, a More menu with Edit label and
// Remove (asked once, in the row), then Add account, the one way to add another. Rows are not a way
// to switch accounts: the account menu is. Remove deletes the account from Volplane with its cache
// and credentials; Gmail is untouched. AI needs no switch here: an entered key is for every
// account.
export function AccountsSettings({ accounts, activeAccountId, onSwitch, onChanged, onAdd, onRemove, onReconnect, state = '', disabled = false }: {
  accounts: AccountsView | null
  activeAccountId: string | null
  // Puts an account on screen before reconnecting it; Settings stays open.
  onSwitch: (id: string) => Promise<void>
  onChanged: () => Promise<void>
  onAdd?: (replaceAccountId?: string) => void
  // Removes an account; the window brings the next one on screen when it was on screen. Without it
  // the account goes and the list is read again.
  onRemove?: (id: string) => Promise<void>
  // Google sign-in for the account on screen.
  onReconnect: () => void | Promise<unknown>
  // What is off with the account on screen; empty when nothing is.
  state?: string
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; label: string } | null>(null)
  // The account being asked about, with what removing it would lose.
  const [removing, setRemoving] = useState<{ id: string; email: string; loss: AccountRemoval } | null>(null)
  const refocus = useRef<string | null>(null)
  const items = accounts?.accounts ?? []
  const idle = !busy && !disabled
  // Cancel and Save put focus back on the row's More button, which the question or the form replaced.
  useEffect(() => {
    if (removing || editing || !refocus.current) return
    document.querySelector<HTMLElement>(`[data-more="${refocus.current}"] button`)?.focus()
    refocus.current = null
  }, [removing, editing])
  useEffect(() => {
    if (removing && !items.some((item) => item.account.id === removing.id)) setRemoving(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, removing])
  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try { await action() } catch (cause) { setError(errorMessage(cause)) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const reconnect = (accountId: string) =>
    void run(async () => {
      if (accountId !== activeAccountId) await onSwitch(accountId)
      void onReconnect()
    })
  // Asks main what would be lost before the question is shown; a send on its way refuses.
  const askRemove = (accountId: string, email: string) =>
    void run(async () => {
      const loss = await window.volplane.accountRemoval({ accountId })
      if (loss.sending) throw new Error('A message is being sent. Remove the account once it has left.')
      setEditing(null)
      setRemoving({ id: accountId, email, loss })
    })
  const remove = (accountId: string) =>
    void run(async () => {
      if (onRemove) await onRemove(accountId)
      else {
        await window.volplane.removeAccount({ accountId })
        await onChanged()
      }
      setRemoving(null)
    })
  const photo = (accountId: string, choose: boolean) =>
    void run(async () => {
      await (choose ? window.volplane.choosePhoto({ accountId }) : window.volplane.resetPhoto({ accountId }))
      await onChanged()
    })
  return (
    <div className="accounts-settings">
      {items.map(({ account, connection, notice, configured, personalClient, photo: accountPhoto, photoChosen }, index) => {
        const title = accountTitle(account)
        const current = activeAccountId === account.id
        const reconnectable = configured && (connection === 'expired' || connection === 'error' || connection === 'disconnected')
        // Only what is off: read-only access, signing in, not connected.
        const stateText = current ? state : connection === 'disconnected' ? 'Not connected' : ''
        const open = editing?.id === account.id || removing?.id === account.id
        return (
          <section key={account.id}>
            <div className="account-row">
              <Menu
                label={`Photo for ${title}`}
                triggerClassName="account-photo"
                align="start"
                disabled={!idle}
                trigger={<AccountMark title={title} hue={index % ACCOUNT_HUES} size="medium" photo={accountPhoto} />}
              >
                <MenuItem onSelect={() => photo(account.id, true)}>Choose photo…</MenuItem>
                {photoChosen && <MenuItem onSelect={() => photo(account.id, false)}>Use Google photo</MenuItem>}
              </Menu>
              {/* Not a way to switch: the account menu is. */}
              <div className="account-identity" aria-current={current ? 'true' : undefined}>
                <strong>{title}</strong>
                {title !== account.email && <span>{account.email}</span>}
                {personalClient && <span>Personal Google client</span>}
              </div>
              <div className="account-actions">
                {stateText && <span className="chip">{stateText}</span>}
                {!open && reconnectable && (
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`Reconnect ${account.email}`}
                    disabled={!idle}
                    onClick={() => reconnect(account.id)}
                  >
                    Reconnect
                  </button>
                )}
                {!open && (
                  <span data-more={account.id}>
                    <Menu label={`More for ${title}`} align="end" disabled={!idle} trigger={<MoreIcon />}>
                      <MenuItem onSelect={() => setEditing({ id: account.id, label: account.label || '' })}>Edit label</MenuItem>
                      {onAdd && <MenuItem onSelect={() => onAdd(account.id)}>{personalClient ? 'Change Google credentials…' : 'Use your own Google Cloud project…'}</MenuItem>}
                      <MenuItem danger onSelect={() => askRemove(account.id, account.email)}>Remove</MenuItem>
                    </Menu>
                  </span>
                )}
              </div>
            </div>
            {(connection === 'expired' || connection === 'error') && <p className="error">{notice || (connection === 'expired' ? 'Google signed this account out.' : 'This account could not connect.')}</p>}
            {editing?.id === account.id ? (
              <form className="button-row" onSubmit={(event) => { event.preventDefault(); void run(async () => { await window.volplane.renameAccount({ accountId: account.id, label: editing.label }); await onChanged(); refocus.current = account.id; setEditing(null) }) }}>
                <input className="dialog-input" aria-label={`Label for ${account.email}`} value={editing.label} maxLength={40} disabled={!idle} autoFocus onChange={(event) => setEditing({ id: account.id, label: event.target.value })} />
                <button type="submit" disabled={!idle || !editing.label.trim()}>Save</button>
                <button type="button" disabled={!idle} onClick={() => { refocus.current = account.id; setEditing(null) }}>Cancel</button>
              </form>
            ) : removing?.id === account.id ? (
              <div className="account-remove" role="group" aria-label={`Remove ${account.email}`}>
                <p>Remove {account.email} from Volplane? Its mail and sign-in are deleted from {thisDevice()}, and nothing in Gmail changes.{lossLine(removing.loss)}</p>
                <div className="button-row">
                  <button type="button" disabled={!idle} autoFocus onClick={() => { refocus.current = account.id; setRemoving(null) }}>Cancel</button>
                  <button type="button" className="danger" disabled={!idle} onClick={() => remove(account.id)}>Remove</button>
                </div>
              </div>
            ) : null}
          </section>
        )
      })}
      {error && <p className="error" role="alert">{error}</p>}
      {/* Said before the browser opens, as for every Google sign-in. */}
      {items.some((item) => item.configured && ['expired', 'error', 'disconnected'].includes(item.connection)) && (
        <p className="setting-note">{googleAccess()}</p>
      )}
      {onAdd && (
        <div className="button-row">
          <button type="button" disabled={!idle || accounts?.connecting} onClick={() => onAdd()}>Add account</button>
        </div>
      )}
    </div>
  )
}
