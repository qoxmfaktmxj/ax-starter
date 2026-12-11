import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { appUsers, employees, organizations } from "../db/schema";

export const payrollProfileStatus = pgEnum("payroll_profile_status", [
  "ACTIVE",
  "CANCELLED",
]);
export const payrollProfileSource = pgEnum("payroll_profile_source", [
  "BASELINE",
  "HR",
]);
export const payrollProfiles = pgTable(
  "payroll_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    effectiveFrom: date("effective_from").notNull(),
    monthlySalary: numeric("monthly_salary", {
      precision: 18,
      scale: 2,
    }).notNull(),
    evidenceRef: varchar("evidence_ref", { length: 160 }).notNull(),
    reason: varchar("reason", { length: 300 }).notNull(),
    status: payrollProfileStatus("status").notNull().default("ACTIVE"),
    source: payrollProfileSource("source").notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by").references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    cancelledBy: uuid("cancelled_by").references(() => appUsers.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancellationReason: varchar("cancellation_reason", { length: 300 }),
  },
  (t) => [
    uniqueIndex("payroll_profile_employee_effective_active_key")
      .on(t.employeeId, t.effectiveFrom)
      .where(sql`${t.status} = 'ACTIVE'`),
    index("payroll_profile_employee_history_idx").on(
      t.employeeId,
      t.effectiveFrom.desc(),
      t.createdAt.desc(),
      t.id.desc(),
    ),
    check("payroll_profile_valid_salary", sql`${t.monthlySalary} >= 0`),
    check(
      "payroll_profile_cancellation_metadata",
      sql`(${t.status} = 'ACTIVE' AND ${t.cancelledAt} IS NULL AND ${t.cancelledBy} IS NULL AND ${t.cancellationReason} IS NULL)
    OR (${t.status} = 'CANCELLED' AND ${t.cancelledAt} IS NOT NULL AND ${t.cancelledBy} IS NOT NULL AND ${t.cancellationReason} IS NOT NULL)`,
    ),
  ],
);
