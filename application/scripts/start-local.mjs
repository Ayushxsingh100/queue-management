import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root=realpathSync(dirname(dirname(fileURLToPath(import.meta.url))))
const [major,minor]=process.versions.node.split('.').map(Number)
if (major!==24 || minor<14) throw new Error('Use Node.js 24.14 or later in the 24.x line')
const cli=join(root,'node_modules','wrangler','bin','wrangler.js')
const vite=join(root,'node_modules','vite','bin','vite.js')
const parent=join(root,'.wrangler')
mkdirSync(parent,{recursive:true})
if (relative(root,realpathSync(parent))!=='.wrangler') throw new Error('Expected a local application .wrangler directory')
const state=join(parent,'phase12-local')
mkdirSync(state,{recursive:true})
const pathInRoot=relative(root,realpathSync(state))
if (isAbsolute(pathInRoot) || pathInRoot!==join('.wrangler','phase12-local') || pathInRoot.startsWith('..'+sep)) {
  throw new Error('The local persistence directory must stay inside the application')
}
const opts={cwd:root,stdio:'inherit',env:{...process.env,WRANGLER_SEND_METRICS:'false'}}
function run(entry,args) {
  const result=spawnSync(process.execPath,[entry,...args],opts)
  if (result.error) throw result.error
  if (result.status!==0) process.exit(result.status??1)
}
run(vite,['build'])
run(cli,['d1','migrations','apply','DB','--config','wrangler.local.jsonc','--local','--persist-to',state])
console.log('Queue workspace is starting at http://localhost:8791 with local persistence.')
const server=spawn(process.execPath,[cli,'dev','--config','wrangler.local.jsonc','--local','--persist-to',state,'--ip','127.0.0.1','--port','8791'],opts)
const shutdown=()=>{if (!server.killed) server.kill()}
process.once('SIGINT',shutdown)
process.once('SIGTERM',shutdown)
server.once('error',error=>{console.error(error.message);process.exitCode=1})
server.once('exit',code=>{process.exitCode=code??0})
