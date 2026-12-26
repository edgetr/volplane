import { useLayoutEffect, useRef, useState } from 'react'
import { AppIcon } from './Envelope'
import {
  FILEVAULT_OFF,
  GoogleSignIn,
  OpenFileVault,
  errorMessage,
  googleAccess,
  googleSignInHint
} from './ui'

// The window while no account exists on this computer: the app icon, what Volplane does with the
// mailbox, and Sign in with Google, which connects directly. No navigation, top bar or list.
export function FirstRun({
  configured,
  connecting,
  fileVault,
  onPersonal,
  onConnect
}: {
  configured: boolean
  // A connection already running (main's own word, also one started before this window opened).
  connecting: boolean
  fileVault: 'on' | 'off' | 'unknown'
  onPersonal: () => void
  onConnect: (cancelled: () => boolean) => Promise<void>
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  // Cancel sign-in was clicked: the connection ending with "cancelled" then says nothing more.
  const cancelled = useRef(false)
  const waiting = busy || connecting
  const action = useRef<HTMLButtonElement>(null)
  // The action is replaced twice on a cancelled sign-in. Keep the keyboard on it.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) action.current?.focus()
  }, [waiting, configured])
  const cancel = () => {
    cancelled.current = true
    void window.volplane.cancelAccountConnection({}).catch((cause) => setError(errorMessage(cause)))
  }
  const connect = async () => {
    if (busyRef.current) return
    setError(null)
    busyRef.current = true
    cancelled.current = false
    setBusy(true)
    try {
      await onConnect(() => cancelled.current)
    } catch (cause) {
      if (!cancelled.current) setError(errorMessage(cause))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return (
    <main
      className="first-run"
      onKeyDown={(event) => {
        if (waiting && event.key === 'Escape' && !event.nativeEvent.isComposing && !event.repeat) {
          event.preventDefault()
          cancel()
        }
      }}
    >
      <h1 className="visually-hidden">Volplane</h1>
      <div className="first-run-column">
        <AppIcon />
        <p className="first-run-note">{googleAccess()}</p>
        <div className="first-run-action">
          {waiting ? (
            <button ref={action} type="button" className="text-button" onClick={cancel}>
              Cancel sign-in
            </button>
          ) : configured ? (
            <GoogleSignIn ref={action} onClick={() => void connect()} />
          ) : (
            <button ref={action} type="button" className="primary" onClick={onPersonal}>
              Set up a Google Cloud project
            </button>
          )}
        </div>
        {/* Its room is kept while nothing waits, so the column doesn't move when it appears. */}
        <div className="first-run-wait" role="status">
          {waiting ? (
            <>
              <p>Sign in with Google in your browser, then return to Volplane.</p>
              {busy && <p>{googleSignInHint}</p>}
            </>
          ) : configured ? (
            <button type="button" className="text-button accent" onClick={onPersonal}>
              Use your own Google Cloud project
            </button>
          ) : null}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="first-run-legal">
          {(
            [
              ['Privacy policy', 'https://volplane.me/privacy'],
              ['Terms of service', 'https://volplane.me/terms']
            ] as const
          ).map(([label, url]) => (
            <button
              key={url}
              type="button"
              className="text-button"
              onClick={() => void window.volplane.openLink({ url }).catch(() => {})}
            >
              {label}
            </button>
          ))}
        </div>
        {fileVault === 'off' && (
          <div className="first-run-filevault">
            <p>{FILEVAULT_OFF}</p>
            <OpenFileVault className="text-button accent" />
          </div>
        )}
      </div>
    </main>
  )
}
