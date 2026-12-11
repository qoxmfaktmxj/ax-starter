import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  integer,
  timestamp,
  check,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organizations, appUsers } from "../db/schema";
export const paySchedules = pgTable(
  "pay_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    effectiveMonth: varchar("effective_month", { length: 7 }).notNull(),
    label: varchar("label", { length: 100 }).notNull(),
    monthOffset: integer("month_offset").notNull(),
    day: integer("day"),
    adjustment: varchar("adjustment", {
      length: 8,
      enum: ["NONE", "PREVIOUS", "NEXT"],
    }).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => appUsers.id),
  },
  (t) => [
    uniqueIndex("pay_schedule_effective_org")
      .on(t.orgId, t.effectiveMonth)
      .where(sql`${t.cancelledAt} is null`),
    check(
      "pay_schedule_values",
      sql`${t.effectiveMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and ${t.monthOffset} in (0,1) and (${t.day} is null or ${t.day} between 1 and 31) and ${t.adjustment} in ('NONE','PREVIOUS','NEXT') and (${t.cancelledAt} is null)=(${t.cancelledBy} is null)`,
    ),
  ],
);
