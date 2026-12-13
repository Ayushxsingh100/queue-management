import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/identity',
  workers: 1,
  timeout: 75_000,
  use: { browserName: 'chromium', baseURL: 'http://localhost:8793', trace: 'off' },
  webServer: {
    command: 'node scripts/test-worker.mjs identity',
    url: 'http://localhost:8793/api/health',
    timeout: 180_000,
    reuseExistingServer: false,
  },
})
