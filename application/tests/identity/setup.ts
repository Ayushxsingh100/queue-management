import { spawnSync } from 'node:child_process'

export default function setup() {
  const output = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--config', 'wrangler.identity-test.jsonc', '--outdir', '.wrangler/identity-fixture'], {
    stdio: 'inherit', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
  })
  if (output.error) throw output.error
  if (output.status !== 0) throw new Error('Failed to bundle the isolated identity harness')
}
