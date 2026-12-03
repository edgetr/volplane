import { defineConfig } from '@playwright/test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export default defineConfig({
  testDir: 'tests',
  testMatch: 'desktop.spec.ts',
  workers: 1,
  timeout: 30000,
  outputDir: join(tmpdir(), 'volplane-desktop-checks'),
  use: { trace: 'off', screenshot: 'off', video: 'off' },
  reporter: 'list'
})
