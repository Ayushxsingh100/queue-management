import { and, guardedWrite,requireFresh,type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query,type Store } from '../persistence/d1/store'
import { industryTemplateIds } from '../contracts/industry-templates'
import { choice,integer } from './finance-authority'
import { workspaceGuard,workspaceReadGuard } from './profile'

export async function readIndustryTemplate(store:Store,session:Session,business:string) {
  const scope=workspaceReadGuard(session,business,true)
  if (!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  return await store.first(query(`SELECT template_id AS template,version FROM business_industry_template
    WHERE business_id=? AND ${scope.text}`,business,...scope.values)) ?? {template:null,version:0}
}

export async function saveIndustryTemplate(store:Store,session:Session,business:string,data:Record<string,unknown>) {
  requireFresh(session)
  const template=choice(data.template,industryTemplateIds)
  const version=integer(data.version,0,1_000_000)
  if (data.confirm!==true) throw new Rejected(400,'template_confirmation_required')
  const scope=and(workspaceGuard(session,business,'manager'),query(
    'coalesce((SELECT version FROM business_industry_template WHERE business_id=?),0)=?',business,version))
  if (!await guardedWrite(store,{type:'operations.template.'+template,actor:session.userId,business},scope,gate=>[
    query(`INSERT INTO business_industry_template SELECT ?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id) DO UPDATE SET template_id=excluded.template_id,version=excluded.version`,
    business,template,version+1,...gate.values),
  ])) throw new Rejected(409,'operation_conflict')
  return {template,version:version+1}
}
