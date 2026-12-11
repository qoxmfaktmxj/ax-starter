import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { WithholdingRate } from "../../contracts/payroll-tax-profiles";
import { appUsers, employees, organizations } from "../db/schema";
import { payrollProfileStatus } from "../payroll-profiles/tables";

export const payrollTaxProfiles = pgTable(
  "payroll_tax_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    effectiveFrom: date("effective_from").notNull(),
    familyCount: integer("family_count").notNull(),
    eligibleChildren: integer("eligible_children").notNull(),
    rate: integer("withholding_rate").$type<WithholdingRate>().notNull(),
    mealExempt: boolean("meal_exempt").notNull(),
    reason: varchar("reason", { length: 300 }).notNull(),
    status: payrollProfileStatus("status").notNull().default("ACTIVE"),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    cancelledBy: uuid("cancelled_by").references(() => appUsers.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancellationReason: varchar("cancellation_reason", { length: 300 }),
  },
  (t) => [
    uniqueIndex("payroll_tax_profile_employee_effective_active_key")
      .on(t.employeeId, t.effectiveFrom)
      .where(sql`${t.status} = 'ACTIVE'`),
    index("payroll_tax_profile_employee_history_idx").on(
      t.employeeId,
      t.effectiveFrom.desc(),
      t.createdAt.desc(),
    ),
    check(
      "payroll_tax_profile_counts",
      sql`${t.familyCount} >= 1 AND ${t.eligibleChildren} >= 0 AND ${t.eligibleChildren} < ${t.familyCount}`,
    ),
    check("payroll_tax_profile_rate", sql`${t.rate} IN (80, 100, 120)`),
    check(
      "payroll_tax_profile_cancellation_metadata",
      sql`(${t.status} = 'ACTIVE' AND ${t.cancelledAt} IS NULL AND ${t.cancelledBy} IS NULL AND ${t.cancellationReason} IS NULL)
    OR (${t.status} = 'CANCELLED' AND ${t.cancelledAt} IS NOT NULL AND ${t.cancelledBy} IS NOT NULL AND ${t.cancellationReason} IS NOT NULL)`,
    ),
  ],
);
