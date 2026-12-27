import { useEffect, useRef, useState } from 'react'
import {
  AI_PROVIDERS,
  effortOf,
  keyProvider,
  type AiModelReasoning,
  type AiProvider,
  type AiReasoning,
  type AiStatus
} from '../shared/ai'
import { aiCommands, type AiCommandId } from '../shared/commands'
import { ModelPicker } from './ModelPicker'
import { BrandMark } from './brands'
import { Hint, Segmented, SelectMenu } from './ui'

export const PROVIDER_LABELS: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  chatgpt: 'ChatGPT'
}
// OpenAI's Sign in with ChatGPT button (developers.openai.com/siwc/ui-ux-guidelines): the white
// ChatGPT logo and "Continue with ChatGPT" on black, in both app themes.
export function ChatGptSignIn({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="chatgpt-sign-in" data-oai-siwc-button disabled={disabled} onClick={onClick}>
      <svg viewBox="0 0 21 21" width="18" height="18" aria-hidden="true">
        <path fill="#ffffff" d="M11.8102 19.1625C11.2327 19.1625 10.6841 19.0528 10.1643 18.8334C9.64459 18.6139 9.18259 18.3078 8.77834 17.9151C8.33944 18.0653 7.88322 18.1404 7.40967 18.1404C6.63582 18.1404 5.91972 17.9498 5.26137 17.5686C4.60302 17.1875 4.07172 16.6677 3.66747 16.0094C3.27477 15.351 3.07842 14.6176 3.07842 13.8091C3.07842 13.4742 3.12462 13.1103 3.21702 12.7176C2.75502 12.2903 2.39697 11.7994 2.14287 11.245C1.88877 10.679 1.76172 10.09 1.76172 9.47785C1.76172 8.85415 1.89454 8.25355 2.16019 7.67605C2.42584 7.09855 2.79544 6.6019 3.26899 6.1861C3.75409 5.75875 4.31427 5.46422 4.94952 5.30252C5.07657 4.64417 5.34222 4.05512 5.74647 3.53537C6.16227 3.00407 6.67047 2.58827 7.27107 2.28797C7.87167 1.98767 8.51269 1.83752 9.19414 1.83752C9.77164 1.83752 10.3203 1.94725 10.84 2.1667C11.3598 2.38615 11.8218 2.69222 12.226 3.08492C12.6649 2.93477 13.1211 2.8597 13.5947 2.8597C14.3685 2.8597 15.0846 3.05027 15.743 3.43142C16.4013 3.81257 16.9269 4.33232 17.3196 4.99067C17.7238 5.64902 17.9259 6.38245 17.9259 7.19095C17.9259 7.5259 17.8797 7.88973 17.7873 8.28242C18.2493 8.70977 18.6074 9.20643 18.8615 9.77238C19.1156 10.3268 19.2426 10.91 19.2426 11.5222C19.2426 12.1459 19.1098 12.7465 18.8442 13.324C18.5785 13.9015 18.2031 14.4039 17.718 14.8313C17.2445 15.2471 16.6901 15.5358 16.0548 15.6975C15.9278 16.3559 15.6564 16.9449 15.2406 17.4647C14.8363 17.996 14.3339 18.4118 13.7333 18.7121C13.1327 19.0124 12.4917 19.1625 11.8102 19.1625ZM7.53094 16.9969C8.10844 16.9969 8.61087 16.8756 9.03822 16.6331L12.2953 14.762C12.4108 14.6811 12.4686 14.5714 12.4686 14.4328V12.9429L8.27592 15.351C8.02182 15.5012 7.76772 15.5012 7.51362 15.351L4.23919 13.4626C4.23919 13.4973 4.23342 13.5377 4.22187 13.5839C4.22187 13.6301 4.22187 13.6994 4.22187 13.7918C4.22187 14.3808 4.36047 14.9237 4.63767 15.4203C4.92642 15.9054 5.32489 16.2866 5.83309 16.5638C6.34129 16.8525 6.90724 16.9969 7.53094 16.9969ZM7.70419 14.1729C7.77349 14.2076 7.83702 14.2249 7.89477 14.2249C7.95252 14.2249 8.01027 14.2076 8.06802 14.1729L9.36739 13.4279L5.19207 11.0024C4.93797 10.8523 4.81092 10.6271 4.81092 10.3268V6.56725C4.23342 6.82135 3.77142 7.21405 3.42492 7.74535C3.07842 8.2651 2.90517 8.8426 2.90517 9.47785C2.90517 10.0438 3.04954 10.5866 3.33829 11.1064C3.62704 11.6261 4.00242 12.0189 4.46442 12.2845L7.70419 14.1729ZM11.8102 18.0191C12.4224 18.0191 12.9768 17.8805 13.4734 17.6033C13.9701 17.3261 14.3628 16.9449 14.6515 16.4598C14.9403 15.9747 15.0846 15.4319 15.0846 14.8313V11.0891C15.0846 10.9505 15.0269 10.8465 14.9114 10.7772L13.5947 10.0149V14.8486C13.5947 15.1489 13.4676 15.3741 13.2135 15.5243L9.93912 17.4127C10.5051 17.817 11.1288 18.0191 11.8102 18.0191ZM12.4686 11.6781V9.32192L10.5108 8.21312L8.53579 9.32192V11.6781L10.5108 12.7869L12.4686 11.6781ZM7.40967 6.15145C7.40967 5.85115 7.53672 5.62592 7.79082 5.47577L11.0652 3.58735C10.4993 3.1831 9.87559 2.98097 9.19414 2.98097C8.58199 2.98097 8.02759 3.11957 7.53094 3.39677C7.03429 3.67397 6.64159 4.05512 6.35284 4.54022C6.07564 5.02532 5.93704 5.56817 5.93704 6.16878V9.89365C5.93704 10.0323 5.99479 10.142 6.11029 10.2228L7.40967 10.9851V6.15145ZM16.2108 14.4328C16.7883 14.1787 17.2445 13.786 17.5794 13.2547C17.9259 12.7234 18.0992 12.1459 18.0992 11.5222C18.0992 10.9562 17.9548 10.4134 17.6661 9.89365C17.3773 9.3739 17.0019 8.9812 16.5399 8.71555L13.3002 6.84445C13.2309 6.79825 13.1673 6.78092 13.1096 6.79248C13.0518 6.79248 12.9941 6.8098 12.9363 6.84445L11.637 7.5721L15.8296 10.0149C15.9567 10.0842 16.0491 10.1766 16.1068 10.2921C16.1761 10.3961 16.2108 10.5231 16.2108 10.6733V14.4328ZM12.7284 5.6317C12.9825 5.47 13.2366 5.47 13.4907 5.6317L16.7825 7.55477C16.7825 7.47393 16.7825 7.36997 16.7825 7.24292C16.7825 6.68852 16.6439 6.163 16.3667 5.66635C16.101 5.15815 15.7141 4.7539 15.2059 4.4536C14.7093 4.1533 14.1318 4.00315 13.4734 4.00315C12.8959 4.00315 12.3935 4.12442 11.9661 4.36697L8.70904 6.23808C8.59354 6.31892 8.53579 6.42865 8.53579 6.56725V8.0572L12.7284 5.6317Z" />
      </svg>
      Continue with ChatGPT
    </button>
  )
}
// A model's own levels under the provider's names, after Default (which names the provider's
// default for the model when it says).
export const reasoningOptions = (reasoning: AiModelReasoning): readonly (readonly [AiReasoning, string])[] => [
  ['default', reasoning.default ? `Default (${reasoning.default})` : 'Default'],
  ...reasoning.levels.map((level) => [level, level.charAt(0).toUpperCase() + level.slice(1)] as const)
]
const KEY_PAGES: Record<AiProvider, string> = {
  openai: 'platform.openai.com',
  anthropic: 'console.anthropic.com',
  openrouter: 'openrouter.ai',
  chatgpt: 'chatgpt.com'
}
export function useAi() {
  const [status, setStatus] = useState<AiStatus | null>(null)
  useEffect(() => {
    let active = true
    const stop = window.volplane.onAiStatus((value) => {
      if (active) setStatus(value)
    })
    void window.volplane
      .aiStatus({})
      .then((value) => {
        if (active) setStatus(value)
      })
      .catch(() => {})
    return () => {
      active = false
      stop()
    }
  }, [])
  return { status, setStatus }
}
export const isFreeRouterModel = (status: AiStatus | null) =>
  status?.provider === 'openrouter' &&
  !!status.selectedModel &&
  (status.selectedModel === 'openrouter/free' ||
    !!status.models.find((model) => model.slug === status.selectedModel)?.free)

// Settings → AI: the provider, its key, the model and its reasoning level when the model has one
// (`basic`); Settings → Advanced: whose keys an account uses and reloading the model list.
export function AiProviderSettings({
  status,
  onChange,
  part = 'basic'
}: {
  status: AiStatus | null
  onChange: (value: AiStatus) => void
  part?: 'basic' | 'advanced'
}) {
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [chosen, setChosen] = useState<AiProvider | null>(null),
    [key, setKey] = useState(''),
    [replacing, setReplacing] = useState(false),
    [signingIn, setSigningIn] = useState(false)
  const provider: AiProvider = chosen ?? status?.provider ?? 'openai'
  const state = status?.providers.find((value) => value.provider === provider)
  const active = status?.provider === provider
  const connected = active && status?.connection === 'connected'
  const selectedModel = status?.models.find((model) => model.slug === status.selectedModel) ?? null
  // The account these settings are for. A result that comes back once another account is on
  // screen, or after the settings closed, is not shown, so they never describe the wrong keys.
  const account = status?.accountId ?? undefined
  const latest = useRef({ account, mounted: true })
  latest.current.account = account
  useEffect(() => {
    latest.current.mounted = true
    return () => {
      latest.current.mounted = false
    }
  }, [])
  // A key typed or a provider chosen for one account never carries over to another.
  useEffect(() => {
    setChosen(null)
    setKey('')
    setReplacing(false)
    setError(null)
  }, [account])
  const run = async (task: () => Promise<AiStatus>) => {
    const started = latest.current.account
    setPending(true)
    setError(null)
    try {
      const result = await task()
      if (!latest.current.mounted || latest.current.account !== started) return false
      onChange(result)
      return true
    } catch (error) {
      if (latest.current.mounted && latest.current.account === started)
        setError(error instanceof Error ? error.message : 'AI is unavailable.')
      return false
    } finally {
      if (latest.current.mounted) setPending(false)
    }
  }
  const commands = aiCommands(
    {
      busy: pending,
      connected: !!connected,
      hasKey: !!state?.configured,
      keyEntered: key.trim().length >= 8,
      storageReady: !!status && status.error?.code !== 'protected_storage_unavailable',
      modelsLoading: status?.modelState === 'loading'
    },
    {
      aiSaveKey: () =>
        void run(() => window.volplane.aiSetKey({ provider, key: key.trim(), ...(account ? { accountId: account } : {}) })).then((saved) => {
          if (!saved) return
          setKey('')
          setReplacing(false)
        }),
      aiRemoveKey: () => void run(() => window.volplane.aiRemoveKey({ provider, ...(account ? { accountId: account } : {}) })),
      aiModels: () => void run(() => window.volplane.aiModels({})),
      aiUsage: () =>
        void window.volplane.aiUsage({}).catch(() => setError('Could not open the usage page.'))
    }
  )
  // Sign in with ChatGPT waits for the browser; Cancel sign-in ends the wait.
  const signIn = () => {
    setSigningIn(true)
    void run(() => window.volplane.aiChatGpt({ ...(account ? { accountId: account } : {}) })).finally(() => {
      if (latest.current.mounted) setSigningIn(false)
    })
  }
  const usage = () => void window.volplane.aiUsage({}).catch(() => setError('Could not open the usage page.'))
  const saveKey = commands.find((command) => command.id === 'aiSaveKey')!
  const button = (id: AiCommandId, className?: string, label?: string) => {
    const command = commands.find((command) => command.id === id)!
    return (
      <button className={className} disabled={!command.enabled} onClick={() => command.execute()}>
        {label ?? command.label}
      </button>
    )
  }
  // With more than one account, each can use the shared keys or keys of its own; the settings
  // below edit whichever this account uses.
  const accounts = status?.accountProviders?.length ?? 0
  const scope = status?.keys ?? 'shared'
  const refused = active && status?.connection === 'reconnect'
  if (part === 'advanced')
    return (
      <section className="settings-section ai-provider" aria-label="AI provider">
        {status?.accountId && accounts > 1 && (
          <div className="setting-row">
            <span>
              Use AI keys for
              <Hint text="Accounts without their own keys use the shared ones." />
            </span>
            <Segmented
              label="Use AI keys for"
              value={scope}
              options={[
                ['shared', 'All accounts'],
                ['own', 'This account only']
              ]}
              onChange={(next) => {
                if (next === scope || !status.accountId) return
                setChosen(null)
                setKey('')
                void run(() =>
                  window.volplane.aiKeyScope({ accountId: status.accountId!, own: next === 'own' })
                )
              }}
            />
          </div>
        )}
        <div className="setting-row">
          <span>Model list</span>
          <div className="button-row">{button('aiModels', 'text-button')}</div>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
    )
  return (
    <section className="settings-section ai-provider">
      <div className="setting-row">
        <span>Provider</span>
        <div className="segmented" role="group" aria-label="AI provider">
          {AI_PROVIDERS.map((value) => {
            const configured = status?.providers.find((p) => p.provider === value)?.configured
            return (
              <button
                key={value}
                type="button"
                aria-pressed={provider === value}
                aria-disabled={pending}
                className={provider === value ? 'on' : undefined}
                onClick={() => {
                  // Keep focus while switching. Only setup for an unconfigured provider
                  // needs a local choice. A configured switch follows the account's status.
                  if (pending) return
                  setChosen(configured ? null : value)
                  setKey('')
                  setReplacing(false)
                  setError(null)
                  if (configured && status?.provider !== value)
                    void run(() => window.volplane.aiProvider({ provider: value, ...(account ? { accountId: account } : {}) }))
                }}
              >
                <BrandMark brand={value} />
                {PROVIDER_LABELS[value]}
              </button>
            )
          })}
        </div>
      </div>
      {provider === 'chatgpt' ? (
        // ChatGPT takes no key: the account signed in, Sign out, and Continue with ChatGPT while
        // none is (or its sign-in ended).
        <div className="setting-row">
          <span>
            {signingIn
              ? 'Finish signing in in your browser.'
              : state?.configured && !state.account
                ? 'Your ChatGPT sign-in has ended.'
                : state?.configured && active && status?.connection === 'reconnect'
                  ? 'ChatGPT refused this sign-in.'
                  : state?.account
                    ? `Signed in as ${state.account}`
                    : 'Use your ChatGPT plan'}
          </span>
          <div className="button-row">
            {/* Also when the sign-in finished but the model list then failed: the tokens are kept,
                so Sign out must stay reachable. */}
            {(state?.configured || state?.account) && !signingIn && button('aiRemoveKey', 'text-button', 'Sign out')}
            {signingIn ? (
              <button type="button" onClick={() => void window.volplane.aiChatGptCancel({}).catch(() => {})}>
                Cancel sign-in
              </button>
            ) : !state?.configured || !state.account || (active && status?.connection === 'reconnect') ? (
              <ChatGptSignIn
                disabled={pending || !status || status.error?.code === 'protected_storage_unavailable'}
                onClick={signIn}
              />
            ) : null}
          </div>
        </div>
      ) : (
        <>
          <div className="setting-row">
            <span>
              {!state?.configured
                ? `Get a key at ${KEY_PAGES[provider]}.`
                : refused
                  ? `${PROVIDER_LABELS[provider]} rejected the key ending in ${state.lastFour}.`
                  : `Key ending in ${state.lastFour}`}
            </span>
            {state?.configured && (
              <div className="button-row">
                {button('aiUsage', 'text-button')}
                {button('aiRemoveKey', 'text-button')}
                {!refused && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={pending}
                    onClick={() => {
                      setKey('')
                      setReplacing(!replacing)
                    }}
                  >
                    {replacing ? 'Keep this key' : 'Replace key'}
                  </button>
                )}
              </div>
            )}
          </div>
          {/* A working key asks for nothing: the field waits behind Replace key. */}
          {(!state?.configured || refused || replacing) && <form
            className="setting-row key-entry"
            onSubmit={(event) => {
              event.preventDefault()
              saveKey.execute()
            }}
          >
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={`${PROVIDER_LABELS[provider]} API key`}
              placeholder={state?.configured ? 'Paste a new key' : 'Paste an API key'}
              value={key}
              autoFocus={replacing}
              disabled={pending}
              onChange={(event) => {
                setKey(event.target.value)
                // A pasted key names its provider by its prefix.
                const detected = keyProvider(event.target.value)
                if (detected && detected !== provider) setChosen(detected)
              }}
            />
            <button type="submit" className="primary" disabled={!saveKey.enabled}>
              {saveKey.label}
            </button>
          </form>}
        </>
      )}
      {connected && status && (
        <div className="setting-row">
          <span>
            Model
            {/* OpenAI's sign-in guidelines ask for the plan and Manage usage where the plan is used. */}
            {provider === 'chatgpt' && <span className="setting-note">Using ChatGPT plan</span>}
          </span>
          <div className="button-row">
            {provider === 'chatgpt' && (
              <button type="button" className="text-button" onClick={usage}>
                Manage usage
              </button>
            )}
            <ModelPicker
              status={status}
              disabled={pending || status.modelState !== 'ready'}
              onSelect={(slug) => void run(() => window.volplane.aiModel({ slug, ...(account ? { accountId: account } : {}) }))}
              onReload={() => commands.find((command) => command.id === 'aiModels')?.execute()}
            />
          </div>
        </div>
      )}
      {connected && status && selectedModel?.reasoning && (
        // Only a model that takes a level shows the row, with the levels it lists and the
        // choice kept for it alone.
        <div className="setting-row">
          <span>Reasoning</span>
          <SelectMenu
            label="Reasoning"
            value={effortOf(status.reasoning, selectedModel)}
            options={reasoningOptions(selectedModel.reasoning)}
            disabled={pending}
            onChange={(effort) =>
              void run(() =>
                window.volplane.aiReasoning({ effort, model: selectedModel.slug, ...(account ? { accountId: account } : {}) })
              )
            }
          />
        </div>
      )}
      {connected && isFreeRouterModel(status) && <p className="setting-note">Free models can be slow or unavailable.</p>}
      {(error || status?.error) && (
        <p
          className="error"
          role="alert"
          title={
            status?.error?.code
              ? `${status.error.code}${status.error.requestId ? ` ${status.error.requestId}` : ''}`
              : undefined
          }
        >
          {error ?? status?.error?.message}
        </p>
      )}
      {status?.notice && (
        <p className="setting-note" role="status">
          {status.notice}
        </p>
      )}
    </section>
  )
}
