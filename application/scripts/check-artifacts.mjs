import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const forbidden = /fixture-owner|X-Foundation-Test-Actor|_harness\/counts|demo\/session|fixture-internal-do-not-expose|-----BEGIN [A-Z ]*PRIVATE KEY-----/
let inspected = 0
for (const folder of ['dist', '.wrangler/dry-run']) {
  assert.ok(existsSync(folder), 'Run both build commands before checking artifacts')
  for (const file of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue
    assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), forbidden)
    inspected++
  }
}
assert.ok(inspected > 3)
console.log(`Verified ${inspected} emitted files for fixture selectors, privileged test identities and private key markers.`)
