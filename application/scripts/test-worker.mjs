import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.argv[2]
if (mode !== 'production' && mode !== 'harness') throw new Error('Choose production or harness')
const harness = mode === 'harness'
const port = harness ? '8792' : '8791'
const config = harness ? 'wrangler.test.jsonc' : 'wrangler.jsonc'
const persist = mkdtempSync(join(tmpdir(), 'queue-foundation-d1-'))
const bin = 'node_modules/wrangler/bin/wrangler.js'
const common = ['--config', config, '--local', '--persist-to', persist]
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' }

function run(args) {
  const outcome = spawnSync(process.execPath, [bin, ...args, ...common], { stdio: 'inherit', env })
  if (outcome.error) throw outcome.error
  if (outcome.status !== 0) process.exit(outcome.status ?? 1)
}

if (harness) {
  run(['d1','migrations','apply','DB'])
  run(['d1','execute','DB','--file','tests/fixtures/tenancy.sql'])
}

const server = spawn(process.execPath, [bin, 'dev', ...common, '--ip', '127.0.0.1', '--port', port],
  { stdio: 'inherit', env })
server.on('error', error => { throw error })
server.on('exit', code => process.exit(code ?? 0))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal))
