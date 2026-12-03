import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
    // The Windows laptop's heavy editor and reader fixtures compete with each other and antivirus
    // scans. Two workers keep their full journeys within the measured per-test ceilings.
    ...(process.platform === 'win32' ? { maxWorkers: 2 } : {})
  }
})
