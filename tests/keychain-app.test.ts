import { afterAll, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  release: true,
  packaged: true,
  mock: false,
  helper: true,
  result: { status: 0 as number | null, stdout: Buffer.from('password'), stderr: Buffer.alloc(0) },
  runs: 0,
  call: null as { args: string[]; options: { stdio?: unknown } } | null,
  platform: 'darwin' as NodeJS.Platform
}))
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return state.packaged
    },
    commandLine: { hasSwitch: (name: string) => name === 'use-mock-keychain' && state.mock }
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`safe:${text}`),
    decryptString: (data: Buffer) => data.toString().slice(5)
  }
}))
vi.mock('../src/main/auth/google-client', () => ({
  get RELEASE() {
    return state.release
  }
}))
vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()), existsSync: () => state.helper }))
vi.mock('node:child_process', () => ({
  spawnSync: (_: string, args: string[], options: { stdio?: unknown }) => {
    state.call = { args, options }
    state.runs++
    return state.result
  }
}))
Object.defineProperty(process, 'resourcesPath', { value: '/Applications/Volplane.app/Contents/Resources', configurable: true })
// Each test runs as the platform it describes, whichever this is.
const platform = process.platform
Object.defineProperty(process, 'platform', { get: () => state.platform, configurable: true })
afterAll(() => Object.defineProperty(process, 'platform', { value: platform, configurable: true }))

const load = async () => {
  vi.resetModules()
  return import('../src/main/auth/keychain')
}
const answer = (status: number | null, stdout = '') => {
  state.result = { status, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }
}

beforeEach(() => {
  Object.assign(state, { release: true, packaged: true, mock: false, helper: true, runs: 0, platform: 'darwin' })
  answer(0, 'password')
})

it("a release encrypts with the helper's password, asked once", async () => {
  const { keychain, keyFrom, seal } = await load()
  const sealed = keychain.encrypt('secret')
  expect(sealed.equals(seal(keyFrom('password'), 'secret'))).toBe(true)
  expect(keychain.decrypt(sealed)).toBe('secret')
  expect(keychain.available()).toBe(true)
  expect(state.runs).toBe(1)
  // The helper answers only down a channel this process alone holds: Node's pipe, never inherited.
  expect(state.call).toEqual({ args: ['read'], options: { stdio: ['ignore', 'pipe', 'pipe'] } })
})

it('a refused channel is asked about once more, and no more', async () => {
  answer(3)
  const { keychain } = await load()
  expect(keychain.available()).toBe(false)
  expect(state.runs).toBe(2)
  expect(keychain.available()).toBe(false)
  expect(state.runs).toBe(2)
})

it.each([
  ['not protected', 6],
  ['stopped by a signal', null],
  ['no password', 0]
])('a release with a helper that gives no password (%s) has no keychain', async (_, status) => {
  answer(status)
  const { keychain } = await load()
  expect(keychain.available()).toBe(false)
  expect(() => keychain.encrypt('secret')).toThrow()
  expect(() => keychain.decrypt(Buffer.from('v10'))).toThrow()
  expect(state.runs).toBe(1)
})

it.each([
  ['a development run', { packaged: false }],
  ['a packaged test build with the mock keychain', { release: false, mock: true }],
  ['a packaged test build with no helper in the bundle', { release: false, helper: false }],
  // The helper answers only a release, so a copy built from source never asks it.
  ['a packaged build from source, helper in the bundle', { release: false }]
])("%s uses Electron's safeStorage", async (_, change) => {
  Object.assign(state, change)
  const { keychain } = await load()
  expect(keychain.encrypt('secret').toString()).toBe('safe:secret')
  expect(keychain.decrypt(Buffer.from('safe:secret'))).toBe('secret')
  expect(state.runs).toBe(0)
})

it("a release started with the mock keychain still asks its helper, never the mock's public password", async () => {
  state.mock = true
  const { keychain, keyFrom, seal } = await load()
  expect(keychain.encrypt('secret').equals(seal(keyFrom('password'), 'secret'))).toBe(true)
  expect(state.runs).toBe(1)
})

it('a release with no helper in the bundle has no keychain', async () => {
  state.helper = false
  const { keychain } = await load()
  expect(keychain.available()).toBe(false)
  expect(() => keychain.encrypt('secret')).toThrow()
  expect(state.runs).toBe(0)
})

it("a Windows release uses Electron's safeStorage, which DPAPI protects, and never looks for a helper", async () => {
  state.platform = 'win32'
  const { keychain } = await load()
  expect(keychain.available()).toBe(true)
  expect(keychain.label).toBe('Windows data protection')
  expect(keychain.encrypt('secret').toString()).toBe('safe:secret')
  expect(keychain.decrypt(Buffer.from('safe:secret'))).toBe('secret')
  expect(state.runs).toBe(0)
})

it('no other platform stores credentials', async () => {
  state.platform = 'linux'
  const { keychain } = await load()
  expect(keychain.available()).toBe(false)
})
