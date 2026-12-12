import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(process.argv[2])
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000')
process.send('ready')
process.once('message', ({ query, params }) => {
  let result
  try { result = { ok: true, rows: db.prepare(query).all(...params) } }
  catch (error) { result = { ok: false, message: error.message } }
  finally { db.close() }
  process.send(result, () => process.disconnect())
})
