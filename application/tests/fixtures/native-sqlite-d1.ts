import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Value } from '../../src/persistence/d1/store'

type Prepared = { sql:string; values:SQLInputValue[] }

// Test-only feasibility adapter. Returning and non-returning DML use the same SQLite engine
// as the schema fixtures. Unsupported binding methods are absent and fail closed.
export function testSQLiteBinding(db:DatabaseSync) {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000')
  const inputs = new WeakMap<object,Prepared>()
  function execute(command:Prepared) {
    const statement=db.prepare(command.sql)
    const results=statement.all(...command.values)
    const writes=/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(command.sql)
    const changes=writes ? Number(db.prepare('SELECT changes() AS n').get()?.n ?? 0) : 0
    return {results,success:true,meta:{changes}}
  }
  const binding = {
    prepare(sql:string) {
      const bind=(...values:Value[])=>{
        const command={sql,values:values.map(value=>value instanceof ArrayBuffer?new Uint8Array(value):value)}
        const prepared={
          async all() {return execute(command)},
          async first() {return execute(command).results[0]??null},
        }
        inputs.set(prepared,command)
        return prepared
      }
      return {...bind(),bind}
    },
    async batch(operations:object[]) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const results=operations.map(operation=>{
          const command=inputs.get(operation)
          if (!command) throw new TypeError('A native statement from this binding is required')
          return execute(command)
        })
        db.exec('COMMIT')
        return results
      } catch (error) { db.exec('ROLLBACK');throw error }
    },
  }
  return binding as unknown as D1Database
}
