import { sql } from "drizzle-orm";
import {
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
import { appUsers, organizations } from "../db/schema";

export const corporations = pgTable("hr_corporations", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 120 }).notNull(),
  businessNumber: varchar("business_number", { length: 10 }).unique(),
  rowVersion: integer("row_version").notNull().default(1),
});

export const corporationAssignments = pgTable(
  "hr_corporation_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    corporationId: uuid("corporation_id")
      .notNull()
      .references(() => corporations.id),
    startsOn: date("starts_on").notNull(),
    reason: varchar("reason", { length: 200 }).notNull(),
    registeredBy: uuid("registered_by")
      .notNull()
      .references(() => appUsers.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => appUsers.id),
  },
  (t) => [
    uniqueIndex("hr_corporation_assignment_date")
      .on(t.orgId, t.startsOn)
      .where(sql`${t.cancelledAt} is null`),
    index("hr_corporation_assignment_history").on(t.orgId, t.startsOn),
    check(
      "hr_corporation_cancel_actor",
      sql`(${t.cancelledAt} is null) = (${t.cancelledBy} is null)`,
    ),
  ],
);
