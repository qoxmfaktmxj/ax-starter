import { sql } from "drizzle-orm";
import {
  date,
  index,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  retirementStatuses,
  type RetirementCheck,
} from "../../contracts/retirement";
import { appUsers, employees } from "../db/schema";

export const retirementStatus = pgEnum("retirement_status", retirementStatuses);
export const retirementItems = pgTable("retirement_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  title: varchar("title", { length: 100 }).notNull(),
  required: boolean("required").notNull().default(true),
});
export const retirementCases = pgTable(
  "retirement_cases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    employeeNo: varchar("employee_no", { length: 20 }).notNull(),
    employeeName: varchar("employee_name", { length: 80 }).notNull(),
    orgName: varchar("org_name", { length: 120 }).notNull(),
    date: date("retirement_date").notNull(),
    reason: varchar("reason", { length: 300 }).notNull(),
    status: retirementStatus("status").notNull().default("DRAFT"),
    rowVersion: integer("row_version").notNull().default(1),
    items: jsonb("items").notNull().$type<RetirementCheck[]>(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    confirmedBy: uuid("confirmed_by").references(() => appUsers.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("retirement_cases_employee_non_cancelled_key")
      .on(t.employeeId)
      .where(sql`${t.status} <> 'CANCELLED'`),
    index("retirement_cases_date_idx").on(t.createdAt.desc(), t.id.desc()),
  ],
);
