import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test as base } from '@playwright/test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { origin } from './helpers'

const migrations = readdirSync('migrations').filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()
const statements = [...migrations.map(name => 'migrations/' + name), 'tests/fixtures/phase2-control.sql']
  .map(file => unstable_splitSqlQuery(readFileSync(file, 'utf8')))

export { expect } from '@playwright/test'
export const test = base.extend<{ isolatedIdentity: Awaited<ReturnType<Miniflare['getD1Database']>> }>({
  // Playwright requires a destructured parameter even for a fixture without dependencies.
  // eslint-disable-next-line no-empty-pattern
  isolatedIdentity: [async ({}, use) => {
    const worker = new Miniflare(convertV4MiniflareOptions({
      name: 'queue-identity-harness', host: '127.0.0.1', port: 8793, compatibilityDate: '2026-12-10',
      modules: true, scriptPath: resolve('.wrangler/identity-fixture/identity-worker.js'),
      bindings: { APP_MODE: 'local', APP_ORIGIN: origin, WEBAUTHN_RP_ID: 'localhost' },
      d1Databases: { DB: 'queue-isolated-identity' },
      durableObjects: { QUEUE_ROOMS: { className: 'QueueInvalidationRoom', useSQLite: true } },
      assets: { directory: resolve('dist'), binding: 'ASSETS', routerConfig: { has_user_worker: true },
        run_worker_first: ['/api', '/api/*', '/app', '/app/*'],
        assetConfig: { not_found_handling: 'single-page-application' } },
    }))
    try {
      const db = await worker.getD1Database('DB')
      for (const batch of statements) await db.batch(batch.map(sql => db.prepare(sql)))
      const check = await fetch(origin + '/api/v2/capabilities')
      if (!check.ok) throw new Error(`Identity fixture readiness failed with HTTP ${check.status}`)
      await use(db)
    } finally {
      await worker.dispose()
    }
  }, { auto: true, timeout: 45_000 }],
})
