import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const forbidden = /fixture-owner|X-Foundation-Test-Actor|_harness\/counts|_phase2-controls|demo\/session|fixture-internal-do-not-expose|synthetic_onboarding_rollback_probe|X-Test-Evaluation-Metrics|-----BEGIN [A-Z ]*PRIVATE KEY-----/
const productionWorkerOnly = /platform_demo_allowlist|enableSyntheticDemoBilling|bootstrapSyntheticPlatform|local_identity_unavailable/
const productionFolder = '.wrangler/production-dry-run'
let inspected = 0
const folders = ['dist', productionFolder, ...(
  process.argv.includes('--evaluation') ? ['.wrangler/evaluation-dry-run'] : []
)]
for (const folder of folders) {
  assert.ok(existsSync(folder), 'Run both build commands before checking artifacts')
  for (const file of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue
    const body = readFileSync(join(file.parentPath, file.name), 'utf8')
    assert.ok(!forbidden.test(body), `Forbidden development marker in ${file.name}`)
    if (folder === productionFolder) {
      assert.ok(!productionWorkerOnly.test(body), `Local identity or demo authority in ${file.name}`)
      if (file.name.endsWith('.js')) assert.ok(!body.includes('queue_local_session'), `Local session handling in ${file.name}`)
    }
    inspected++
  }
}
assert.ok(inspected > 3)
console.log(`Verified ${inspected} emitted files for fixture selectors, privileged test identities and private key markers.`)
