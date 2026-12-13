import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  timeout: 30_000,
  use: { browserName: 'chromium', baseURL: 'http://127.0.0.1:8787' },
  webServer: {
    command: 'npm run db:migrate && npm run db:seed && npm run dev',
    url: 'http://127.0.0.1:8787/api/health',
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
