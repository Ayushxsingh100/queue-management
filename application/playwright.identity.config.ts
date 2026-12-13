import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/identity',
  workers: 1,
  timeout: 75_000,
  use: { browserName: 'chromium', baseURL: 'http://localhost:8793', trace: 'off' },
  globalSetup: './tests/identity/setup.ts',
})
