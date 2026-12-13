import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { getPlatformProxy } from 'wrangler'

const [persistTo, acknowledgement] = process.argv.slice(2)
if (!persistTo || acknowledgement !== '--synthetic-local' || !statSync(resolve(persistTo)).isDirectory()) {
  throw new Error('Supply an existing disposable Wrangler persistence directory and --synthetic-local')
}

const storage = resolve(persistTo, 'v3')
if (!statSync(storage).isDirectory()) throw new Error('Run local migrations in this disposable directory first')
const proxy = await getPlatformProxy({ configPath: 'wrangler.local.jsonc', persist: { path: storage } })
const vite = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' })
try {
  const { runLocalScheduler } = await vite.ssrLoadModule('/src/business/local-system-jobs.ts')
  const { Store } = await vite.ssrLoadModule('/src/persistence/d1/store.ts')
  console.log(JSON.stringify(await runLocalScheduler(new Store(proxy.env.DB))))
} finally {
  await Promise.all([vite.close(), proxy.dispose()])
}
