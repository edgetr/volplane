import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({
  app: {},
  BrowserWindow: {},
  dialog: {},
  Notification: {},
  session: {},
  shell: {}
}))
const { fileVaultState } = await import('../src/main/desktop')

it('reads fdesetup status as on, off or unknown', () => {
  expect(fileVaultState('FileVault is On.\n')).toBe('on')
  expect(fileVaultState('Encryption in progress: Percent completed = 12.5\n')).toBe('on')
  expect(fileVaultState('FileVault is Off.\n')).toBe('off')
  expect(fileVaultState('FileVault is On.\nDecryption in progress: Percent completed = 40\n')).toBe(
    'off'
  )
  expect(fileVaultState('')).toBe('unknown')
  expect(fileVaultState('Error: unexpected output')).toBe('unknown')
})
