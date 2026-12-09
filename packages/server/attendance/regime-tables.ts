import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  jsonb,
  pgTable,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  WorkRegimeAssignment,
  WorkRegimeReview,
} from "../../contracts/work-regimes";
import { appUsers, employees, organizations } from "../db/schema";

export const workRegimeAssignments = pgTable(
  "work_regime_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    from: date("starts_on").notNull(),
    to: date("ends_on").notNull(),
    assignment: jsonb("assignment").$type<WorkRegimeAssignment>().notNull(),
    assignedBy: uuid("assigned_by")
      .notNull()
      .references(() => appUsers.id),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("work_regime_employee_dates").on(t.employeeId, t.from, t.to),
    check(
      "work_regime_assignment_period",
      sql`${t.from} <= ${t.to} and ${t.assignment}->>'from' = ${t.from}::text and ${t.assignment}->>'to' = ${t.to}::text`,
    ),
  ],
);

export const workRegimeSettlements = pgTable(
  "work_regime_settlements",
  {
    assignmentId: uuid("assignment_id")
      .primaryKey()
      .references(() => workRegimeAssignments.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    from: date("starts_on").notNull(),
    to: date("ends_on").notNull(),
    snapshot: jsonb("snapshot").$type<WorkRegimeReview>().notNull(),
    closedBy: uuid("closed_by")
      .notNull()
      .references(() => appUsers.id),
    closedAt: timestamp("closed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("work_regime_settlement_employee_dates").on(
      t.employeeId,
      t.from,
      t.to,
    ),
    check("work_regime_settlement_period", sql`${t.from} <= ${t.to}`),
  ],
);
