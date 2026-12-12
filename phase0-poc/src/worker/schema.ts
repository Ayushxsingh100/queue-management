import { check, foreignKey, index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

export const businesses = sqliteTable('businesses', {
  id: text('id').primaryKey().notNull(),
})

export const branches = sqliteTable('branches', {
  tenantId: text('tenant_id').notNull().references(() => businesses.id),
  id: text('id').notNull(),
}, (branch) => [primaryKey({ columns: [branch.tenantId, branch.id] })])

export const staff = sqliteTable('staff', {
  tenantId: text('tenant_id').notNull(),
  branchId: text('branch_id').notNull(),
  id: text('id').notNull(),
}, (staff) => [
  primaryKey({ columns: [staff.tenantId, staff.branchId, staff.id] }),
  foreignKey({ columns: [staff.tenantId, staff.branchId], foreignColumns: [branches.tenantId, branches.id] }),
])

export const appointments = sqliteTable('appointments', {
  tenantId: text('tenant_id').notNull(),
  branchId: text('branch_id').notNull(),
  id: text('id').notNull(),
  staffId: text('staff_id').notNull(),
  start: integer('starts_at').notNull(),
  end: integer('ends_at').notNull(),
}, (appointment) => [
  primaryKey({ columns: [appointment.tenantId, appointment.id] }),
  foreignKey({
    columns: [appointment.tenantId, appointment.branchId, appointment.staffId],
    foreignColumns: [staff.tenantId, staff.branchId, staff.id],
  }),
  check('appointment_interval', sql`${appointment.start} < ${appointment.end}`),
  index('appointments_resource_time').on(appointment.tenantId, appointment.branchId, appointment.staffId, appointment.end),
])

export const lanes = sqliteTable('lanes', {
  tenantId: text('tenant_id').notNull(),
  branchId: text('branch_id').notNull(),
  id: text('id').notNull(),
  version: integer('version').notNull().default(0),
}, (lane) => [
  primaryKey({ columns: [lane.tenantId, lane.branchId, lane.id] }),
  foreignKey({ columns: [lane.tenantId, lane.branchId], foreignColumns: [branches.tenantId, branches.id] }),
])

export const entries = sqliteTable('queue_entries', {
  tenantId: text('tenant_id').notNull(),
  branchId: text('branch_id').notNull(),
  laneId: text('lane_id').notNull(),
  requestId: text('request_id').notNull(),
  token: integer('token').notNull(),
}, (entry) => [
  primaryKey({ columns: [entry.tenantId, entry.requestId] }),
  foreignKey({
    columns: [entry.tenantId, entry.branchId, entry.laneId],
    foreignColumns: [lanes.tenantId, lanes.branchId, lanes.id],
  }),
  unique('queue_lane_token').on(entry.tenantId, entry.branchId, entry.laneId, entry.token),
  check('positive_token', sql`${entry.token} > 0`),
])
