import { defineConfig } from '@playwright/test'

const isBrowser = process.argv.includes('browser')
const isIntegration = process.argv.includes('integration')

export default defineConfig({
  testDir: 'tests',
  workers: 1,
  timeout: 30_000,
  use: { browserName: 'chromium' },
  projects: [
    { name: 'integration', testMatch: '**/*.integration.spec.ts', use: { baseURL: 'http://127.0.0.1:8792' } },
    { name: 'browser', testMatch: '**/*.browser.spec.ts', use: { baseURL: 'http://127.0.0.1:8791' } },
  ],
  webServer: [
    ...(!isIntegration ? [{
      command: 'node scripts/test-worker.mjs production', url: 'http://127.0.0.1:8791/api/health',
      timeout: 180_000, reuseExistingServer: false,
    }] : []),
    ...(!isBrowser ? [{
      command: 'node scripts/test-worker.mjs harness', url: 'http://127.0.0.1:8792/api/health',
      timeout: 180_000, reuseExistingServer: false,
    }] : []),
  ],
})
