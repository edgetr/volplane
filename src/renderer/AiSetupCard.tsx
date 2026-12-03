import { useEffect, useRef, useState } from 'react'
import { AI_PROVIDERS, keyProvider, type AiProvider } from '../shared/ai'
import type { Ai } from './Ai'
import { ChatGptSignIn, PROVIDER_LABELS } from './AiProvider'
import { errorMessage } from './ui'

// The Inbox's AI setup, inline: Continue with ChatGPT signs in to use the ChatGPT plan, or paste a
// key, Volplane tells the provider from its prefix (or asks), and main checks it against the
// provider's model list and starts on its recommended model. Either is all AI needs; Settings → AI
// does the same.
export function AiSetupCard({
  ai,
  accountId,
  onClose,
  onDismiss
}: {
  ai: Ai
  accountId: string
  // Set up: the key is in.
  onClose: () => void
  // Not now: the card stays away; Settings → AI still sets AI up.
  onDismiss: () => void
}) {
  const [key, setKey] = useState('')
  const [asking, setAsking] = useState(false)
  const [pending, setPending] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The account on screen. A key typed for one account never carries over to another, and an
  // answer that comes back once another account is on screen (or the card is gone) is dropped.
  const current = useRef({ accountId, mounted: true })
  current.current.accountId = accountId
  useEffect(() => {
    current.current.mounted = true
    return () => {
      current.current.mounted = false
    }
  }, [])
  useEffect(() => {
    setKey('')
    setAsking(false)
    setError(null)
    setPending(false)
    setSigningIn(false)
  }, [accountId])
  const still = (started: string) => current.current.mounted && current.current.accountId === started
  const verify = async (provider: AiProvider) => {
    const started = accountId
    setPending(true)
    setError(null)
    try {
      const status = await window.volplane.aiSetKey({ provider, key: key.trim(), accountId: started })
      if (!still(started)) return
      ai.setStatus(status)
      setKey('')
      setAsking(false)
      onClose()
    } catch (cause) {
      if (still(started)) setError(errorMessage(cause))
    } finally {
      if (still(started)) setPending(false)
    }
  }
  // Waits for the browser; a cancelled sign-in comes back without ChatGPT set up.
  const signIn = async () => {
    const started = accountId
    setSigningIn(true)
    setError(null)
    try {
      const status = await window.volplane.aiChatGpt({ accountId: started })
      if (!still(started)) return
      ai.setStatus(status)
      if (status.provider === 'chatgpt' && status.connection === 'connected') onClose()
    } catch (cause) {
      if (still(started)) setError(errorMessage(cause))
    } finally {
      if (still(started)) setSigningIn(false)
    }
  }
  const submit = () => {
    const provider = keyProvider(key)
    if (provider) void verify(provider)
    else setAsking(true)
  }
  return (
    <section className="ai-card ai-setup-card" aria-label="Set up AI">
      <div className="ai-card-heading">
        <strong>Set up AI</strong>
      </div>
      <p>Optional. AI sorts your Inbox and drafts replies. It runs on your ChatGPT plan, or on an API key: a code you create on the website of OpenAI, Anthropic or OpenRouter, which bills you for what AI uses.</p>
      <div className="button-row">
        {signingIn ? (
          <>
            <span>Finish signing in in your browser.</span>
            <button type="button" onClick={() => void window.volplane.aiChatGptCancel({}).catch(() => {})}>
              Cancel sign-in
            </button>
          </>
        ) : (
          <ChatGptSignIn disabled={pending} onClick={() => void signIn()} />
        )}
      </div>
      <form
        className="ai-card-key"
        onSubmit={(event) => {
          event.preventDefault()
          if (key.trim().length >= 8 && !pending) submit()
        }}
      >
        <input
          type="password"
          className="dialog-input"
          autoComplete="off"
          spellCheck={false}
          aria-label="API key"
          placeholder="Paste an API key"
          value={key}
          disabled={pending || signingIn}
          onChange={(event) => {
            setKey(event.target.value)
            setAsking(false)
            setError(null)
          }}
        />
        <button type="submit" className="primary" disabled={pending || signingIn || key.trim().length < 8}>
          {pending ? 'Checking…' : 'Continue'}
        </button>
      </form>
      {asking && (
        <div className="ai-card-which" role="group" aria-label="Which provider is this key for?">
          <span>Which provider is this key for?</span>
          {AI_PROVIDERS.filter((provider) => provider !== 'chatgpt').map((provider) => (
            <button key={provider} type="button" className="chip" disabled={pending} onClick={() => void verify(provider)}>
              {PROVIDER_LABELS[provider]}
            </button>
          ))}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="button-row">
        <button type="button" className="text-button" onClick={onDismiss}>
          Not now
        </button>
      </div>
    </section>
  )
}
