import { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AccountsView, ConnectAccount } from '../shared/accounts'
import { CloseIcon } from './icons'
import { GoogleSignIn, errorMessage, googleAccess } from './ui'

// Adding an account is signing in with Google: Volplane reads Gmail only.
export function AddAccount({
  open,
  onClose,
  accounts,
  onConnect
}: {
  open: boolean
  onClose: () => void
  accounts: AccountsView | null
  onConnect: (input: ConnectAccount) => Promise<void>
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const configured = accounts?.configured ?? false
  const connect = async () => {
    if (busyRef.current) return
    setError(null)
    busyRef.current = true
    setBusy(true)
    try {
      await onConnect({ provider: 'gmail' })
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busyRef.current) {
          setError(null)
          onClose()
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog add-account-dialog" aria-describedby={undefined}>
          <div className="dialog-heading">
            <Dialog.Title>Add account</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="icon-button"
                aria-label="Close Add account"
                disabled={busy}
              >
                <CloseIcon />
              </button>
            </Dialog.Close>
          </div>
          <p className="setting-note">{googleAccess()}</p>
          {!configured && (
            <p className="error" role="status">
              This build has no Google desktop client configured.
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="button-row">
            {busy ? (
              <button
                type="button"
                onClick={() =>
                  void window.volplane
                    .cancelAccountConnection({})
                    .catch((cause) => setError(errorMessage(cause)))
                }
              >
                Cancel sign-in
              </button>
            ) : (
              <GoogleSignIn disabled={!configured} onClick={() => void connect()} />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
