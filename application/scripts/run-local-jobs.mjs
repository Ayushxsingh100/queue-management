import { readFileSync, statSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

function trace(stage) {
  if (process.env.SAMAYVO_LOCAL_JOB_TRACE === '1') {
    writeSync(2, JSON.stringify({ stage, elapsedMs: Math.round(process.uptime()*1000) })+'\n')
  }
}

async function openLocalD1(storage,precompiledTest) {
  const configPath='wrangler.scheduler.jsonc'
  if (!precompiledTest) {
    const { getPlatformProxy } = await import('wrangler')
    trace('imports-ready')
    trace('proxy-start')
    return getPlatformProxy({configPath,persist:{path:storage},remoteBindings:false})
  }

  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare')
  trace('imports-ready')
  const config=JSON.parse(readFileSync(configPath,'utf8'))
  const database=config.d1_databases.find(binding=>binding.binding==='DB')
  if (!database) throw new Error('The synthetic scheduler fixture requires its configured DB binding')
  trace('proxy-start')
  const emulator=new Miniflare(convertV4MiniflareOptions({
    name:config.name,compatibilityDate:config.compatibility_date,modules:true,
    script:'export default {fetch(){return new Response(null,{status:404})}}',
    d1Databases:{DB:database.database_id},resourcePersistencePath:storage,
  }))
  try {
    return {env:{DB:await emulator.getD1Database('DB')},dispose:()=>emulator.dispose()}
  } catch(error) {
    await emulator.dispose()
    throw error
  }
}

trace('child-start')

const [persistTo, acknowledgement, mode, ...extra] = process.argv.slice(2)
const crashHook = extra.includes('--crash-after-claim')
const precompiledTest = extra.includes('--precompiled-test')
const filteredExtra = extra.filter(arg => arg !== '--crash-after-claim' && arg !== '--precompiled-test')
const capabilityArg = filteredExtra[0] && !filteredExtra[0].startsWith('--') ? filteredExtra[0] : undefined
if (!persistTo || acknowledgement !== '--synthetic-local' || (mode && mode !== '--watch' && mode !== '--once') || filteredExtra.length > 1 || !statSync(resolve(persistTo)).isDirectory()) {
  throw new Error('Supply an existing disposable Wrangler persistence directory and --synthetic-local')
}

const storage = resolve(persistTo, 'v3')
if (!statSync(storage).isDirectory()) throw new Error('Run local migrations in this disposable directory first')
if (precompiledTest && mode !== '--once') throw new Error('The precompiled fixture is for one-shot synthetic tests')
const proxy = await openLocalD1(storage,precompiledTest)
trace('proxy-ready')
let vite
const shutdown = new AbortController()
const stop = () => shutdown.abort()
process.once('SIGINT',stop)
process.once('SIGTERM',stop)
try {
  let modules
  if (precompiledTest) {
    modules = await import(pathToFileURL(resolve(persistTo, 'pub05-scheduler.mjs')).href)
    trace('bundle-ready')
  } else {
    const { createServer } = await import('vite')
    vite = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' })
    trace('vite-ready')
    modules = { ...await vite.ssrLoadModule('/src/business/local-system-jobs.ts'),
      ...await vite.ssrLoadModule('/src/persistence/d1/store.ts') }
    trace('ssr-ready')
  }
  const { claimLocalJob, runLocalScheduler, runLocalSchedulerTick, Store } = modules
  if (crashHook) {
    trace('claim-start')
    const claim = await claimLocalJob(new Store(proxy.env.DB), capabilityArg, true)
    trace('claim-returned')
    // Pipe writes from console.log may still be pending when the process dies.
    writeSync(1, JSON.stringify({ event: 'claimed_before_crash', claim })+'\n')
    trace('marker-written')
    if (claim) process.kill(process.pid, 'SIGKILL')
  }
  let idleSeconds=1
  do {
    try {
      const store=new Store(proxy.env.DB)
      const result=capabilityArg || precompiledTest ? await runLocalScheduler(store,capabilityArg) : await runLocalSchedulerTick(store)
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
  await Promise.all([vite?.close(), proxy.dispose()])
  trace('cleanup-finished')
}
