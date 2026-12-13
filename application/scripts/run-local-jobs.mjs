import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'vite'
import { getPlatformProxy } from 'wrangler'

const [persistTo, acknowledgement, mode, ...extra] = process.argv.slice(2)
if (!persistTo || acknowledgement !== '--synthetic-local' || (mode && mode !== '--watch') || extra.length || !statSync(resolve(persistTo)).isDirectory()) {
  throw new Error('Supply an existing disposable Wrangler persistence directory and --synthetic-local')
}

const storage = resolve(persistTo, 'v3')
if (!statSync(storage).isDirectory()) throw new Error('Run local migrations in this disposable directory first')
const proxy = await getPlatformProxy({ configPath: 'wrangler.local.jsonc', persist: { path: storage } })
const vite = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' })
const shutdown = new AbortController()
const stop = () => shutdown.abort()
process.once('SIGINT',stop)
process.once('SIGTERM',stop)
try {
  const { runLocalScheduler } = await vite.ssrLoadModule('/src/business/local-system-jobs.ts')
  const { Store } = await vite.ssrLoadModule('/src/persistence/d1/store.ts')
  let idleSeconds=1
  do {
    try {
      const result=await runLocalScheduler(new Store(proxy.env.DB))
      if(mode !== '--watch' || result.claimed) console.log(JSON.stringify(result))
      idleSeconds=result.claimed ? 1 : Math.min(30,idleSeconds*2)
    } catch(error) {
      if(mode !== '--watch') throw error
      // Lease recovery remains bounded by the expiry in the database.
      console.error(JSON.stringify({event:'local_scheduler_tick_failed'}))
      idleSeconds=Math.min(30,Math.max(5,idleSeconds*2))
    }
    if(mode !== '--watch' || shutdown.signal.aborted) break
    await delay(idleSeconds*1000,undefined,{signal:shutdown.signal}).catch(error=>{
      if(error.name!=='AbortError') throw error
    })
  } while(!shutdown.signal.aborted)
} finally {
  process.removeListener('SIGINT',stop)
  process.removeListener('SIGTERM',stop)
  await Promise.all([vite.close(), proxy.dispose()])
}
