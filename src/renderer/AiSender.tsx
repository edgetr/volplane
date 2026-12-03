import { useEffect, useState } from 'react'
import type { Account, AccountsView } from '../shared/accounts'
import { CheckIcon, ChevronDownIcon } from './icons'
import { Menu, MenuItem } from './ui'

export function useAiSender(origin: string | null) {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [choice, setChoice] = useState<{ origin: string | null; id: string } | null>(null)
  useEffect(() => {
    if (!window.volplane) return
    let live = true
    let revision = 0
    const read = (view: AccountsView) => {
      if (live)
        setAccounts(
          view.accounts
            .filter((value) => value.connection === 'connected')
            .map((value) => value.account)
        )
    }
    if (typeof window.volplane.accounts === 'function')
      void window.volplane
        .accounts({})
        .then((view) => {
          if (!revision) read(view)
        })
        .catch(() => {})
    const off = window.volplane.onAccounts?.((view) => {
      revision++
      read(view)
    })
    return () => {
      live = false
      off?.()
    }
  }, [])
  // The user's choice for this mailbox; otherwise the mailbox on screen, which is the one Ask AI
  // reads; otherwise the sole connected account.
  const selected =
    choice?.origin === origin && accounts.some((value) => value.id === choice.id)
      ? choice.id
      : origin && accounts.some((value) => value.id === origin)
        ? origin
        : accounts.length === 1
          ? accounts[0]!.id
          : null
  return { accounts, selected, choose: (id: string) => setChoice({ origin, id }) }
}

export function SenderPicker({
  accounts,
  value,
  onChange,
  disabled = false,
  above = false
}: {
  accounts: Account[]
  value: string | null
  onChange: (id: string) => void
  disabled?: boolean
  above?: boolean
}) {
  const current = accounts.find((account) => account.id === value)
  return (
    <Menu
      label="Sending account"
      triggerLabel={`From: ${current?.email ?? 'Choose account'}`}
      align="start"
      placement={above ? 'above' : 'below'}
      triggerClassName="ai-sender-trigger"
      disabled={disabled || !accounts.length}
      trigger={
        <>
          <span>{current?.email ?? 'Choose account'}</span>
          <ChevronDownIcon size={12} />
        </>
      }
    >
      {accounts.map((account) => (
        <MenuItem
          key={account.id}
          checked={value === account.id}
          onSelect={() => onChange(account.id)}
        >
          <span className="ai-sender-option">
            <bdi>{account.email}</bdi>
            <span className="ai-sender-check" aria-hidden="true">
              {value === account.id && <CheckIcon size={13} />}
            </span>
          </span>
        </MenuItem>
      ))}
    </Menu>
  )
}
