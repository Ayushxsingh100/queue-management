import { mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildEvaluationFixtureStatements } from '../tests/fixtures/evaluation-fixture.ts'

export { buildEvaluationFixtureStatements }

const [fileArg, flagArg, modeArg] = process.argv.slice(2)
if (!fileArg || flagArg !== '--confirm-synthetic-only' || (modeArg && modeArg !== '--recreate')) {
  throw new Error('Usage: node scripts/seed-evaluation-fixture.mjs <sqlite-file> --confirm-synthetic-only [--recreate]')
}

const target = realpathSync(fileArg)
const existing = new DatabaseSync(target)
try {
  const nonSynthetic = existing.prepare("SELECT count(*) AS n FROM businesses WHERE slug NOT LIKE 'synthetic-%'").get()
  if (nonSynthetic.n !== 0) throw new Error('Refusing to seed or recreate database containing non-synthetic businesses')
} finally {
  existing.close()
}

if (modeArg === '--recreate') {
  const stagingDir = mkdtempSync(join(dirname(target), '.recreate-eval-'))
  const staged = join(stagingDir, 'recreated.sqlite')
  const migrationsDir = new URL('../migrations/', import.meta.url)
  const db = new DatabaseSync(staged)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL')
    const files = readdirSync(migrationsDir).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()
    db.exec('BEGIN IMMEDIATE; ' + files.map(name => readFileSync(new URL(name, migrationsDir), 'utf8')).join('\n') + '\nCOMMIT;')
    db.exec('BEGIN IMMEDIATE')
    for (const sql of buildEvaluationFixtureStatements(Date.now())) db.exec(sql)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  renameSync(staged, target)
  rmSync(stagingDir, { recursive: true, force: true })
  console.log(JSON.stringify({ seeded: 'synthetic-eval-studio', recreated: true, status: 'ok' }))
} else {
  const db = new DatabaseSync(target)
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
    try {
      for (const sql of buildEvaluationFixtureStatements(Date.now())) db.exec(sql)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    db.close()
  }
  console.log(JSON.stringify({ seeded: 'synthetic-eval-studio', recreated: false, status: 'ok' }))
}
