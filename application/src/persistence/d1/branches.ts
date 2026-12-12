import { drizzle } from 'drizzle-orm/d1'
import { sql, type SQL } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import type { BranchRepository, BranchView, RenameBranch, RenameResult } from '../../application/branches'
import type { ScopeRequest, VerifiedScope } from '../../domain/scope'

const renameOperation = 'branch.rename.v1'

const dialect = new SQLiteSyncDialect()

function permissionSelect(scope: ScopeRequest | VerifiedScope) {
  return sql`
  SELECT 1
  FROM branches AS b
  JOIN businesses AS t ON t.id = b.business_id
  JOIN memberships AS m ON m.business_id = b.business_id
  JOIN users AS u ON u.id = m.user_id
  WHERE b.business_id = ${scope.businessId} AND b.id = ${scope.branchId} AND m.user_id = ${scope.actorId}
    AND t.status = 'active' AND m.status = 'active' AND u.status = 'active'
    AND EXISTS (
      SELECT 1 FROM role_permissions AS p
      WHERE p.business_id = m.business_id AND p.permission_id = ${scope.permission}
        AND (p.role_id = m.role_id OR EXISTS (
          SELECT 1 FROM branch_grants AS g
          WHERE g.business_id = b.business_id AND g.branch_id = b.id
            AND g.user_id = m.user_id AND g.role_id = p.role_id
        ))
    )
  `
}

interface Receipt {
  command_id: string
  fingerprint: string
  result_json: string
}

export class D1BranchRepository implements BranchRepository {
  private readonly orm

  constructor(private readonly db: D1Database) {
    this.orm = drizzle(db)
  }

  private prepare(statement: SQL): D1PreparedStatement {
    const query = dialect.sqlToQuery(statement)
    return this.db.prepare(query.sql).bind(...query.params)
  }

  async grants(scope: ScopeRequest): Promise<boolean> {
    return Boolean(await this.orm.get(permissionSelect(scope)))
  }

  async read(scope: VerifiedScope): Promise<BranchView | undefined> {
    if (scope.permission !== 'branch:read') return
    return this.orm.get<BranchView>(sql`
      SELECT id, display_name AS displayName, version
      FROM branches WHERE business_id = ${scope.businessId} AND id = ${scope.branchId}
        AND EXISTS (${permissionSelect(scope)})
    `)
  }

  async rename(scope: VerifiedScope, command: RenameBranch): Promise<RenameResult> {
    if (scope.permission !== 'branch:manage') return { kind: 'denied' }
    const { businessId, branchId, actorId } = scope
    const { displayName, key, commandId, fingerprint, occurredAt } = command
    const result = await this.db.batch<Receipt>([
      this.prepare(sql`
        INSERT INTO command_receipts (business_id, branch_id, actor_id, operation, idempotency_key,
          command_id, fingerprint, result_json, created_at)
        SELECT business_id, id, ${actorId}, ${renameOperation}, ${key}, ${commandId}, ${fingerprint},
          json_object('id', id, 'displayName', ${displayName}, 'version', version + 1), ${occurredAt}
        FROM branches
        WHERE business_id = ${businessId} AND id = ${branchId} AND EXISTS (${permissionSelect(scope)})
        ON CONFLICT (business_id, actor_id, operation, idempotency_key) DO NOTHING
      `),
      this.db.prepare(`
        UPDATE branches SET display_name = ?, version = version + 1
        WHERE business_id = ? AND id = ?
          AND EXISTS (SELECT 1 FROM command_receipts WHERE business_id = ? AND branch_id = ? AND command_id = ?)
      `).bind(displayName, businessId, branchId, businessId, branchId, commandId),
      this.db.prepare(`
        INSERT INTO audit_records (business_id, branch_id, command_id, action, created_at)
        SELECT business_id, branch_id, command_id, operation, created_at FROM command_receipts
        WHERE business_id = ? AND branch_id = ? AND command_id = ?
      `).bind(businessId, branchId, commandId),
      this.db.prepare(`
        INSERT INTO outbox (business_id, branch_id, event_id, kind, payload_json, available_at)
        SELECT business_id, branch_id, command_id, 'branch.renamed.v1',
          json_object('version', json_extract(result_json, '$.version')), created_at FROM command_receipts
        WHERE business_id = ? AND branch_id = ? AND command_id = ?
      `).bind(businessId, branchId, commandId),
      this.prepare(sql`
        SELECT command_id, fingerprint, result_json FROM command_receipts
        WHERE business_id = ${businessId} AND actor_id = ${actorId} AND operation = ${renameOperation}
          AND idempotency_key = ${key} AND EXISTS (${permissionSelect(scope)})
      `),
    ])
    const receipt = result.at(-1)?.results[0]
    if (!receipt) return { kind: 'denied' }
    if (receipt.fingerprint !== fingerprint) return { kind: 'conflict' }
    const branch = JSON.parse(receipt.result_json) as BranchView
    return { kind: receipt.command_id === commandId ? 'applied' : 'replayed', branch }
  }
}
