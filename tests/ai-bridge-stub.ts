import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings'
import { AI_PROVIDERS, type AiStatus } from '../src/shared/ai'
import { defaultAgentSettings } from '../src/shared/agents'
export const disconnectedAi: AiStatus = {
  connection: 'disconnected',
  provider: null,
  providers: AI_PROVIDERS.map((provider) => ({ provider, configured: false, lastFour: null, verifiedAt: null })),
  models: [],
  modelsAt: null,
  selectedModel: null,
  reasoning: 'default',
  modelState: 'empty',
  error: null,
  notice: null,
  request: null,
  costs: []
}
export const readyAi: AiStatus = {
  ...disconnectedAi,
  connection: 'connected',
  provider: 'openrouter',
  providers: disconnectedAi.providers.map((value) =>
    value.provider === 'openrouter' ? { ...value, configured: true, lastFour: 'ated', verifiedAt: 1 } : value
  ),
  models: [{ slug: 'openrouter/free', name: 'Free router (any free model)', free: true }],
  selectedModel: 'openrouter/free',
  modelState: 'ready'
}
// Settings → AI's drafting, files and people, empty.
export const assistStubs = {
  aiPeople: async () => [],
  aiFiles: async () => ({ enabled: false, folders: [] }),
  aiAutoDraft: async () => null,
  aiAutoDraftStatus: async () => ({
    settings: { enabled: false, enabledAt: null, allow: [], block: [] },
    drafted: 0,
    skipped: 0,
    cost: null,
    running: false,
    error: null
  }),
  agents: async () => ({
    installs: { claude: null, codex: null },
    settings: defaultAgentSettings(),
    discovered: [],
    tasks: []
  }),
  onAgents: () => () => {},
  onOpenAiChat: () => () => {}
}
export const SEEN_SETTINGS: Settings = { ...DEFAULT_SETTINGS, welcome: 'done', aiCard: 'dismissed' }
export const aiBridgeStub = {
  aiStatus: async () => disconnectedAi,
  onAiStatus: () => () => {},
  aiSummary: async () => null,
  aiChat: async () => null,
  aiChats: async () => ({ chats: [], more: false }),
  aiPreferences: async () => [],
  ...assistStubs,
  // Past the one-time welcome and the Inbox's AI setup card, which their own tests cover.
  settings: async () => SEEN_SETTINGS,
  saveSettings: async (value: Settings) => value,
  onSettings: () => () => {},
  onOpenThread: () => () => {},
  onCompose: () => () => {},
  onCloseDraft: () => () => {},
  onFlushInput: () => () => {},
  onInputResumed: () => () => {},
  onDiscardInput: () => () => {},
  holdInput: async () => null,
  flushedInput: async () => null,
  droppedInput: async () => null,
  // A development build: no updater.
  updateStatus: async () => ({
    current: '0.1.0',
    enabled: false,
    checking: false,
    checkedAt: null,
    update: { state: 'idle' as const }
  }),
  onUpdate: () => () => {}
}

// A fake key store with only the shared keys: the key-profile methods every account resolves to,
// read through the fake's own vault, key and update.
export function sharedKeys<T extends object>(store: T) {
  const fake = store as unknown as {
    vault: () => { provider: unknown; keys: unknown }
    update?: (change: (value: { provider: unknown; keys: unknown }) => unknown) => Promise<void> | void
  }
  return Object.assign(store, {
    profileOf: () => 'shared',
    ownProfiles: () => [],
    active: () => fake.vault().provider,
    profile: () => ({ provider: fake.vault().provider, keys: fake.vault().keys }),
    updateProfile: (_profile: string, change: (value: { provider: unknown; keys: unknown }) => { provider: unknown; keys: unknown }) =>
      fake.update?.((current) => {
        const next = change({ provider: current.provider, keys: current.keys })
        return { ...current, provider: next.provider, keys: next.keys }
      }),
    setOwn: async () => {}
  })
}
