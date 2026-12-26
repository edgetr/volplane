import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AccountsView, ConnectAccount } from '../shared/accounts'
import type { Result } from '../shared/contracts'
import { CloseIcon } from './icons'
import { GoogleSignIn, errorMessage, googleAccess, googleSignInHint } from './ui'

const PERSONAL = 'https://console.cloud.google.com/auth/overview/personal?clientType=desktop'
const GMAIL = 'https://console.cloud.google.com/apis/library/gmail.googleapis.com'

export function AddAccount({
  open,
  onClose,
  accounts,
  onConnect,
  personal = false,
  replaceAccountId
}: {
  open: boolean
  onClose: (connected: boolean) => void
  accounts: AccountsView | null
  onConnect: (input: ConnectAccount, cancelled: () => boolean) => Promise<void>
  personal?: boolean
  replaceAccountId?: string
}) {
  const configured = !!accounts?.configured
  const existing = accounts?.accounts.find((item) => item.account.id === replaceAccountId)
  const [own, setOwn] = useState(personal || !configured || !!replaceAccountId)
  const [file, setFile] = useState<Result<'importGoogleClient'>>(null)
  const [busy, setBusy] = useState<'import' | 'connect' | null>(null)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const cancelled = useRef(false)
  const action = useRef<HTMLButtonElement>(null)
  // A frame can run before React replaces the old step after an asynchronous import.
  useLayoutEffect(() => {
    if (open && busy !== 'import') action.current?.focus()
  }, [open, busy, own, file])
  useEffect(() => {
    if (file)
      return () => {
        void window.volplane.forgetGoogleClient({ handle: file.handle }).catch(() => {})
      }
  }, [file])
  const visit = (url: string) => {
    setError(null)
    void window.volplane.openLink({ url }).catch((cause) => setError(errorMessage(cause)))
  }
  const choose = async (dropped?: File) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy('import')
    setError(null)
    try {
      const next = await window.volplane.importGoogleClient(dropped)
      if (next) setFile(next)
    } catch (cause) {
      setFile(null)
      setError(errorMessage(cause))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }
  const connect = async () => {
    if (busyRef.current || (own && !file)) return
    setError(null)
    busyRef.current = true
    cancelled.current = false
    setBusy('connect')
    try {
      await onConnect({
        provider: 'gmail',
        ...(replaceAccountId && { replaceAccountId }),
        ...(own && file && { clientHandle: file.handle })
      }, () => cancelled.current)
      onClose(true)
    } catch (cause) {
      if (!cancelled.current) setError(errorMessage(cause))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }
  const cancel = () => {
    cancelled.current = true
    void window.volplane.cancelAccountConnection({}).catch((cause) => setError(errorMessage(cause)))
  }
  const toggle = () => {
    setOwn(!own)
    setError(null)
    setFile(null)
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busyRef.current) onClose(false)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog add-account-dialog"
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (busy !== 'connect') return
            event.preventDefault()
            if (!event.isComposing && !event.repeat) cancel()
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            action.current?.focus()
          }}
        >
          <div className="dialog-heading">
            <Dialog.Title>
              {own
                ? 'Use your own Google Cloud project'
                : replaceAccountId
                  ? 'Use Volplane’s Google sign-in'
                  : 'Add account'}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="icon-button" aria-label="Close" disabled={!!busy}>
                <CloseIcon />
              </button>
            </Dialog.Close>
          </div>
          <p className="setting-note">{googleAccess()}</p>
          {existing && (
            <p className="setting-note">
              Sign in as <strong>{existing.account.email}</strong>. Your mail and drafts stay in
              place.
            </p>
          )}
          {existing && (file || !own) && (
            <p className="setting-note">
              This changes sign-in on this computer only. To remove Volplane’s earlier access
              everywhere, open your{' '}
              <button
                type="button"
                className="text-button accent"
                onClick={() => visit('https://myaccount.google.com/connections')}
              >
                Google connections
              </button>
              .
            </p>
          )}
          {busy === 'connect' ? (
            <div className="google-steps">
              <p role="status">
                Continue in your browser.{' '}
                {own ? 'Use the account that created your Google project.' : googleSignInHint}
              </p>
              <button
                type="button"
                className="text-button accent"
                ref={action}
                onClick={cancel}
              >
                Cancel sign-in
              </button>
            </div>
          ) : (
            <div className="google-steps">
              {own && !file && (
                <>
                  <p>
                    In Google Cloud, create a personal project with the Gmail account you want to
                    connect. Choose <strong>Desktop app</strong>, then{' '}
                    <strong>Download JSON</strong>.
                  </p>
                  <button
                    type="button"
                    ref={action}
                    className="primary"
                    onClick={() => visit(PERSONAL)}
                  >
                    Open Google Cloud
                  </button>
                  <button
                    type="button"
                    className="google-drop"
                    data-dragging={dragging || undefined}
                    disabled={!!busy}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setDragging(true)
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(event) => {
                      event.preventDefault()
                      setDragging(false)
                      const files = event.dataTransfer.files
                      if (files.length !== 1)
                        return setError('Drop one Google JSON file at a time.')
                      void choose(files[0])
                    }}
                    onClick={() => void choose()}
                  >
                    {busy ? 'Checking file…' : 'Choose a JSON file or drop it here'}
                  </button>
                  <p className="setting-note">
                    Only use a file you created yourself. Volplane encrypts its copy on this
                    computer after sign-in.
                  </p>
                </>
              )}
              {own && file && (
                <>
                  <p role="status">
                    <strong>{file.project ?? 'Desktop client'}</strong> is ready.{' '}
                    <button
                      type="button"
                      className="text-button accent"
                      onClick={() => {
                        setFile(null)
                        setError(null)
                      }}
                    >
                      Change file
                    </button>
                  </p>
                  <p>
                    Enable the Gmail API for this project, then sign in with the same Google
                    account.
                  </p>
                  <button
                    type="button"
                    ref={action}
                    className="secondary"
                    onClick={() =>
                      visit(
                        file.project
                          ? GMAIL + '?project=' + encodeURIComponent(file.project)
                          : GMAIL
                      )
                    }
                  >
                    Open Gmail API
                  </button>
                </>
              )}
              {(!own || file) && (
                <GoogleSignIn ref={!own ? action : undefined} onClick={() => void connect()} />
              )}
              {configured && (!personal || existing?.personalClient) && (
                <button
                  type="button"
                  className="text-button accent"
                  disabled={!!busy}
                  onClick={toggle}
                >
                  {own
                    ? replaceAccountId
                      ? 'Use Volplane’s Google sign-in'
                      : 'Back'
                    : 'Use your own Google Cloud project'}
                </button>
              )}
            </div>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
