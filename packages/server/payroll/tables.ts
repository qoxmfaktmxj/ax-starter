import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  PayrollItemKind,
  PayrollNonTaxableKind,
  PayrollSnapshot,
} from "../../contracts/payroll";
import { employees, organizations } from "../db/schema";

export const payrollItems = pgTable(
  "payroll_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<PayrollItemKind>().notNull(),
    enabled: boolean("enabled").notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    accountCode: text("account_code"),
    nonTaxable: text("non_taxable").$type<PayrollNonTaxableKind>(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const payrollRuns = pgTable(
  "payroll_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    month: text("month").notNull(),
    snapshot: jsonb("snapshot").$type<PayrollSnapshot>().notNull(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [unique().on(t.employeeId, t.month)],
);
