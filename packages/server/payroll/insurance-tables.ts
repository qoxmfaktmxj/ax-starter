import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  PayrollInsuranceAdjustment,
  PayrollInsuranceKind,
} from "../../contracts/payroll-insurance";
import { appUsers, employees, organizations } from "../db/schema";

export const payrollInsuranceNotices = pgTable(
  "payroll_insurance_notices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    month: text("month").notNull(),
    kind: text("kind").$type<PayrollInsuranceKind>().notNull(),
    rowVersion: integer("row_version").notNull(),
    basisAmount: numeric("basis_amount", { precision: 14, scale: 0 }),
    reference: text("reference").notNull(),
    ordinaryAmount: numeric("ordinary_amount", {
      precision: 14,
      scale: 0,
    }).notNull(),
    adjustments: jsonb("adjustments")
      .$type<PayrollInsuranceAdjustment[]>()
      .notNull(),
    confirmedBy: uuid("confirmed_by")
      .notNull()
      .references(() => appUsers.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (row) => [
    unique().on(row.employeeId, row.month, row.kind, row.rowVersion),
    check(
      "payroll_insurance_kind",
      sql`${row.kind} in ('pension','health','longTermCare','employment')`,
    ),
    check(
      "payroll_insurance_month",
      sql`${row.month} ~ '^(19|20)[0-9]{2}-(0[1-9]|1[0-2])$'`,
    ),
    check(
      "payroll_insurance_notice_values",
      sql`${row.rowVersion} > 0 and ${row.ordinaryAmount} >= 0 and (${row.basisAmount} is null or ${row.basisAmount} >= 0)`,
    ),
  ],
);
