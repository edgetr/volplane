import { useRef, useState } from 'react'
import { AppIcon } from './Envelope'
import { FILEVAULT_OFF, GoogleSignIn, OpenFileVault, errorMessage, googleAccess } from './ui'

// The window while no account exists on this computer: the app icon, what Volplane does with the
// mailbox, and Sign in with Google, which connects directly. No navigation, top bar or list.
export function FirstRun({
  configured,
  connecting,
  fileVault,
  onConnect
}: {
  configured: boolean
  // A connection already running (main's own word, also one started before this window opened).
  connecting: boolean
  fileVault: 'on' | 'off' | 'unknown'
  onConnect: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  // Cancel sign-in was clicked: the connection ending with "cancelled" then says nothing more.
  const cancelled = useRef(false)
  const connect = async () => {
    if (busyRef.current) return
    setError(null)
    busyRef.current = true
    cancelled.current = false
    setBusy(true)
    try {
      await onConnect()
    } catch (cause) {
      if (!cancelled.current) setError(errorMessage(cause))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return (
    <main className="first-run">
      <h1 className="visually-hidden">Volplane</h1>
      <div className="first-run-column">
        <AppIcon />
        <p className="first-run-note">{googleAccess()}</p>
        {!configured && (
          <p className="error" role="status">
            This build has no Google desktop client configured.
          </p>
        )}
        <div className="first-run-action">
          {busy || connecting ? (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                cancelled.current = true
                void window.volplane.cancelAccountConnection({}).catch((cause) => setError(errorMessage(cause)))
              }}
            >
              Cancel sign-in
            </button>
          ) : (
            <GoogleSignIn disabled={!configured} onClick={() => void connect()} />
          )}
        </div>
        {/* Its room is kept while nothing waits, so the column doesn't move when it appears. */}
        <div className="first-run-wait" role="status">
          {(busy || connecting) && (
            <>
              <p>Continue in your browser to sign in to Google.</p>
              <p>Google then says it hasn’t verified Volplane. Choose Advanced, then Go to Volplane (unsafe).</p>
            </>
          )}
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
