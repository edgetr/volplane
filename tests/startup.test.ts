import { beforeEach, expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings'

const os = vi.hoisted(() => ({
  isPackaged: true,
  openAtLogin: false,
  status: 'not-registered',
  // Windows: the entry's switch in Startup apps.
  approved: true,
  set: vi.fn()
}))
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return os.isPackaged
    },
    getLoginItemSettings: () => ({ openAtLogin: os.openAtLogin, status: os.status, executableWillLaunchAtLogin: os.openAtLogin && os.approved }),
    setLoginItemSettings: (value: { openAtLogin: boolean }) => os.set(value)
  },
  BrowserWindow: {},
  dialog: {},
  Notification: {},
  session: {},
  shell: {}
}))
const { Desktop } = await import('../src/main/desktop')
const { setWindows } = await import('../src/shared/platform')

beforeEach(() => {
  os.isPackaged = true
  os.openAtLogin = false
  os.status = 'not-registered'
  os.approved = true
  os.set.mockReset().mockImplementation((value: { openAtLogin: boolean }) => {
    os.openAtLogin = value.openAtLogin
    os.approved = true
    os.status = value.openAtLogin ? 'enabled' : 'not-registered'
  })
})
const desktop = () => {
  const saved = { ...DEFAULT_SETTINGS }
  const repo = {
    setting: (_key: string, parse: (value: unknown) => Settings) => parse(saved),
    saveSetting: vi.fn((_key: string, value: Settings) => Object.assign(saved, value)),
    account: () => null
  }
  return { owner: new Desktop(repo as unknown as MailRepository, () => {}), repo }
}
it('registers and removes the packaged app, reading external macOS changes', () => {
  const { owner, repo } = desktop()
  expect(
    owner.saveSettings({ ...DEFAULT_SETTINGS, openAtLogin: true, changeOpenAtLogin: true })
      .openAtLogin
  ).toBe(true)
  expect(os.set).toHaveBeenLastCalledWith({ openAtLogin: true })
  expect(repo.saveSetting).toHaveBeenCalledOnce()
  os.openAtLogin = false
  expect(owner.settings().openAtLogin).toBe(false)
  os.openAtLogin = true
  expect(owner.saveSettings({ ...DEFAULT_SETTINGS, changeOpenAtLogin: true }).openAtLogin).toBe(
    false
  )
  expect(os.set).toHaveBeenLastCalledWith({ openAtLogin: false })
})
it('reports refused registration without saving success, and never registers Electron in development', () => {
  const { owner, repo } = desktop()
  os.set.mockImplementation(() => {})
  expect(() =>
    owner.saveSettings({ ...DEFAULT_SETTINGS, openAtLogin: true, changeOpenAtLogin: true })
  ).toThrow()
  expect(repo.saveSetting).not.toHaveBeenCalled()
  os.isPackaged = false
  os.set.mockClear()
  expect(() =>
    owner.saveSettings({ ...DEFAULT_SETTINGS, openAtLogin: true, changeOpenAtLogin: true })
  ).toThrow()
  expect(os.set).not.toHaveBeenCalled()
})
it('an unrelated setting save cannot undo an external macOS login-item change', () => {
  const { owner } = desktop()
  os.openAtLogin = true
  const stale = owner.settings()
  os.openAtLogin = false
  const saved = owner.saveSettings({ ...stale, theme: 'dark' })
  expect(saved).toMatchObject({ theme: 'dark', openAtLogin: false })
  expect(os.set).not.toHaveBeenCalled()
})

it('on Windows, an entry turned off in Startup apps reads off, and turning it on registers it again', () => {
  setWindows(true)
  try {
    const { owner } = desktop()
    owner.saveSettings({ ...DEFAULT_SETTINGS, openAtLogin: true, changeOpenAtLogin: true })
    os.approved = false
    expect(owner.settings().openAtLogin).toBe(false)
    os.set.mockClear()
    expect(owner.saveSettings({ ...DEFAULT_SETTINGS, openAtLogin: true, changeOpenAtLogin: true }).openAtLogin).toBe(true)
    expect(os.set).toHaveBeenLastCalledWith({ openAtLogin: true })
  } finally {
    setWindows(false)
  }
})
