import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miniflare,convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { loadProofApp,proveRecurringIsolation } from '../tests/fixtures/recurring-isolation-proof.mjs'

const scratch=await mkdtemp(join(tmpdir(),'samayvo-recurring-workerd-'))
const worker=new Miniflare(convertV4MiniflareOptions({
  name:'samayvo-recurring-isolation',modules:true,compatibilityDate:'2026-12-10',
  script:'export default {fetch(){return new Response("synthetic")}}',d1Databases:{DB:'recurring-isolation'},
}))
try {
  const app=await loadProofApp(scratch)
  const db=await worker.getD1Database('DB')
  await proveRecurringIsolation(app,db,sql=>db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement))),
    value=>console.log(JSON.stringify(value)))
  console.log('Local Workerd recurring isolation proof passed')
} finally {
  await worker.dispose()
  await rm(scratch,{recursive:true,force:true})
}
