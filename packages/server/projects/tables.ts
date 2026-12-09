import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { ProjectTaskStatus } from "../../contracts/projects";
import { appUsers, employees, organizations } from "../db/schema";

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    title: varchar("title", { length: 120 }).notNull(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => employees.id),
    budget: numeric("budget", { precision: 16, scale: 0 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("projects_org_created_idx").on(t.orgId, t.createdAt, t.id),
    check("projects_budget_check", sql`${t.budget} >= 0`),
  ],
);

export const projectTasks = pgTable(
  "project_tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    title: varchar("title", { length: 120 }).notNull(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => employees.id),
    status: varchar("status", { length: 6 })
      .$type<ProjectTaskStatus>()
      .default("TODO")
      .notNull(),
    rowVersion: integer("row_version").default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("project_tasks_project_idx").on(t.projectId, t.createdAt, t.id),
    check(
      "project_tasks_status_check",
      sql`${t.status} in ('TODO', 'DOING', 'DONE')`,
    ),
  ],
);

export const projectTimeEntries = pgTable(
  "project_time_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => projectTasks.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    date: date("date").notNull(),
    minutes: integer("minutes").notNull(),
    hourlyRate: numeric("hourly_rate", { precision: 15, scale: 0 }).notNull(),
    cost: numeric("cost", { precision: 17, scale: 0 }).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("project_time_entries_task_idx").on(t.taskId, t.date, t.id),
    check("project_time_minutes_check", sql`${t.minutes} between 1 and 1440`),
    check(
      "project_time_cost_check",
      sql`${t.hourlyRate} >= 0 and ${t.cost} = round(${t.hourlyRate} * ${t.minutes} / 60)`,
    ),
  ],
);
