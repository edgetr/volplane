import { expect, it } from 'vitest'
import { DEBUG_SWITCHES, refusedSwitch, refusedVariable } from '../src/main/startup'

const has = (...names: string[]) => (name: string) => names.includes(name)

it.each(DEBUG_SWITCHES.map((name) => [name]))('a release refuses to start with --%s', (name) => {
  expect(refusedSwitch(true, has(name))).toBe(name)
})

it('a release starts with switches that open nothing to other programs', () => {
  expect(refusedSwitch(true, has())).toBeNull()
  expect(refusedSwitch(true, has('disk-cache-size', 'use-mock-keychain', 'remote-debugging'))).toBeNull()
})

it('development and package:mac builds keep the switches Playwright and perf drive them with', () => {
  expect(refusedSwitch(false, has('remote-debugging-port', 'inspect', 'use-mock-keychain'))).toBeNull()
})

it('a release refuses to start with a variable that prints what main does, and keeps a proxy', () => {
  expect(refusedVariable(true, { NODE_DEBUG: 'fetch' })).toBe('NODE_DEBUG')
  expect(refusedVariable(true, { NODE_DEBUG_NATIVE: 'tls' })).toBe('NODE_DEBUG_NATIVE')
  expect(refusedVariable(true, { NODE_DEBUG: '' })).toBe('NODE_DEBUG')
  // A company Mac's proxy and certificate settings stay (the fuses already ignore the certificates).
  expect(refusedVariable(true, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy:8080', NODE_EXTRA_CA_CERTS: '/corp.pem' })).toBeNull()
  expect(refusedVariable(false, { NODE_DEBUG: 'fetch' })).toBeNull()
})
