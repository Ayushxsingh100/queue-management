import { spawnSync } from 'node:child_process'

export default function setup() {
  for (const [config,outputDir] of [['wrangler.identity-test.jsonc','.wrangler/identity-fixture'],
    ['wrangler.candidate.jsonc','.wrangler/candidate-fixture'],
    ['wrangler.evaluation.jsonc','.wrangler/evaluation-fixture']] as const) {
    const output = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
      '--config', config, '--outdir', outputDir], {
      stdio: 'inherit', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
    })
    if (output.error) throw output.error
    if (output.status !== 0) throw new Error(`Failed to bundle ${config}`)
  }
}
