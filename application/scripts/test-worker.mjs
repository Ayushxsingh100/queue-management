import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.argv[2]
if (mode !== 'production' && mode !== 'harness' && mode !== 'identity') throw new Error('Choose production, harness or identity')
const harness = mode === 'harness'
const identity = mode === 'identity'
const port = identity ? '8793' : harness ? '8792' : '8791'
const config = identity ? 'wrangler.identity-test.jsonc' : harness ? 'wrangler.test.jsonc' : 'wrangler.jsonc'
const persist = mkdtempSync(join(tmpdir(), 'queue-foundation-d1-'))
const bin = 'node_modules/wrangler/bin/wrangler.js'
const common = ['--config', config, '--local', '--persist-to', persist]
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' }

function run(args) {
  const outcome = spawnSync(process.execPath, [bin, ...args, ...common], { stdio: 'inherit', env })
  if (outcome.error) throw outcome.error
  if (outcome.status !== 0) process.exit(outcome.status ?? 1)
}

if (identity || harness) {
  run(['d1','migrations','apply','DB'])
}
if (harness) {
  run(['d1','execute','DB','--file','tests/fixtures/tenancy.sql'])
}
if (identity) {
  run(['d1','execute','DB','--file','tests/fixtures/phase2-control.sql'])
}

const server = spawn(process.execPath, [bin, 'dev', ...common, '--ip', '127.0.0.1', '--port', port],
  { stdio: 'inherit', env })
server.on('error', error => { throw error })
server.on('exit', code => process.exit(code ?? 0))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal))
