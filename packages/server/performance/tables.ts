import {
  date,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  PerformanceCriterion,
  PerformanceResult,
  PerformanceSnapshot,
} from "../../contracts/performance";
import { employees, organizations } from "../db/schema";

export const performanceCycles = pgTable("performance_cycles", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  title: text("title").notNull(),
  beginsOn: date("begins_on").notNull(),
  endsOn: date("ends_on").notNull(),
  criteria: jsonb("criteria").$type<PerformanceCriterion[]>().notNull(),
  rowVersion: integer("row_version").notNull().default(1),
});

export const performanceReviews = pgTable(
  "performance_reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    cycleId: uuid("cycle_id")
      .notNull()
      .references(() => performanceCycles.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    evaluatorId: uuid("evaluator_id")
      .notNull()
      .references(() => employees.id),
    snapshot: jsonb("snapshot").$type<PerformanceSnapshot>().notNull(),
    result: jsonb("result").$type<PerformanceResult>(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (row) => [unique().on(row.cycleId, row.employeeId)],
);
