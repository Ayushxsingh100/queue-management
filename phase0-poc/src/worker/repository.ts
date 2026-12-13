import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import type { Snapshot } from '../protocol'
import { appointments, branches, entries } from './schema'

export type BranchScope = Readonly<{ tenantId: string; branchId: string }>

export async function authorizeBranch(db: D1Database, tenantId: string, branchId: string): Promise<BranchScope | undefined> {
  const branch = await drizzle(db).select({ id: branches.id }).from(branches)
    .where(and(eq(branches.tenantId, tenantId), eq(branches.id, branchId))).get()
  if (branch) return { tenantId, branchId }
}

export class BranchRepository {
  private readonly db

  constructor(database: D1Database, private readonly scope: BranchScope) {
    this.db = drizzle(database)
  }

  async reserve(start: number, end: number) {
    const appointment = { ...this.scope, staffId: 'staff-one', id: crypto.randomUUID(), start, end }
    await this.db.insert(appointments).values(appointment).run()
    return { id: appointment.id, start, end }
  }

  async issueToken(requestId: string) {
    const { tenantId, branchId } = this.scope
    const inserted = await this.db.get<{ token: number }>(sql`
      INSERT INTO queue_entries (tenant_id, branch_id, lane_id, request_id, token)
      SELECT tenant_id, branch_id, id, ${requestId}, version + 1
      FROM lanes
      WHERE tenant_id = ${tenantId} AND branch_id = ${branchId} AND id = 'general'
      ON CONFLICT (tenant_id, request_id) DO NOTHING
      RETURNING token
    `)
    if (inserted) return { token: inserted.token, created: true }

    const entry = await this.db.select({
      branchId: entries.branchId, laneId: entries.laneId, token: entries.token,
    }).from(entries).where(and(eq(entries.tenantId, tenantId), eq(entries.requestId, requestId))).get()
    if (!entry) throw new Error('Queue lane fixture is missing')
    if (entry.branchId !== branchId || entry.laneId !== 'general') return
    return { token: entry.token, created: false }
  }

  async snapshot(): Promise<Snapshot> {
    const { tenantId, branchId } = this.scope
    const rows = await this.db.all<{ version: number; token: number | null }>(sql`
      SELECT lanes.version, queue_entries.token
      FROM lanes LEFT JOIN queue_entries ON
        queue_entries.tenant_id = lanes.tenant_id
        AND queue_entries.branch_id = lanes.branch_id
        AND queue_entries.lane_id = lanes.id
      WHERE lanes.tenant_id = ${tenantId} AND lanes.branch_id = ${branchId} AND lanes.id = 'general'
      ORDER BY queue_entries.token DESC
      LIMIT 50
    `)
    if (!rows.length) throw new Error('Queue lane fixture is missing')
    return { version: rows[0].version, tokens: rows.flatMap(({ token }) => token === null ? [] : [token]) }
  }
}
