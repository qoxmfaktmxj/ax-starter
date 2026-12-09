import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  MaintenanceAction,
  MaintenanceSource,
  MaintenanceStatus,
} from "../../contracts/maintenance";
import { fixedAssets } from "../assets/tables";
import { appUsers, employees, organizations } from "../db/schema";

const master = () => ({
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  code: text("code").notNull(),
});
export const maintenanceEquipment = pgTable(
  "maintenance_equipment",
  {
    ...master(),
    name: text("name").notNull(),
    location: text("location").notNull(),
    assetId: uuid("asset_id")
      .unique()
      .references(() => fixedAssets.id),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const maintenancePlans = pgTable(
  "maintenance_plans",
  {
    ...master(),
    equipmentId: uuid("equipment_id")
      .notNull()
      .references(() => maintenanceEquipment.id),
    title: text("title").notNull(),
    dueDate: date("due_date").notNull(),
    intervalDays: integer("interval_days").notNull(),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    check(
      "maintenance_plan_interval",
      sql`${t.intervalDays} between 1 and 3650`,
    ),
  ],
);

export const maintenanceTickets = pgTable(
  "maintenance_tickets",
  {
    ...master(),
    equipmentId: uuid("equipment_id")
      .notNull()
      .references(() => maintenanceEquipment.id),
    planId: uuid("plan_id").references(() => maintenancePlans.id),
    dueDate: date("due_date"),
    source: text("source").$type<MaintenanceSource>().notNull(),
    requester: text("requester").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    status: text("status").$type<MaintenanceStatus>().notNull().default("OPEN"),
    assigneeId: uuid("assignee_id").references(() => employees.id),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    unique().on(t.planId, t.dueDate),
    index("maintenance_equipment_tickets").on(t.equipmentId),
    check(
      "maintenance_ticket_status",
      sql`${t.status} in ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'CLOSED')`,
    ),
    check(
      "maintenance_ticket_assignee",
      sql`(${t.status} = 'OPEN') = (${t.assigneeId} is null)`,
    ),
    check(
      "maintenance_ticket_source",
      sql`(${t.source} = 'PREVENTIVE' and ${t.planId} is not null and ${t.dueDate} is not null) or (${t.source} in ('INTERNAL', 'CUSTOMER') and ${t.planId} is null and ${t.dueDate} is null)`,
    ),
  ],
);

export const maintenanceLogs = pgTable(
  "maintenance_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => maintenanceTickets.id),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    event: text("event").$type<MaintenanceAction>().notNull(),
    note: text("note").notNull().default(""),
    minutes: integer("minutes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("maintenance_ticket_logs").on(t.ticketId, t.createdAt),
    check(
      "maintenance_log_minutes",
      sql`(${t.event} = 'log' and ${t.minutes} between 1 and 1440) or (${t.event} <> 'log' and ${t.minutes} = 0)`,
    ),
  ],
);
