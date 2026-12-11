import { sql } from "drizzle-orm";
import {
  check,
  date,
  integer,
  pgTable,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { WorkCalendarKind } from "../../contracts/day-work";
import { appUsers, organizations } from "../db/schema";

export const workCalendarDays = pgTable(
  "work_calendar_days",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    date: date("date").notNull(),
    kind: varchar("kind", { length: 8 }).$type<WorkCalendarKind>().notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    // MANUAL 또는 항목을 만든 국가 공휴일 데이터셋 버전(KR-YYYY.MM.DD).
    source: varchar("source", { length: 40 }).notNull().default("MANUAL"),
    savedBy: uuid("saved_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    unique("work_calendar_org_date_key").on(t.orgId, t.date),
    check("work_calendar_kind_check", sql`${t.kind} in ('HOLIDAY', 'WORKDAY')`),
    check("work_calendar_name_check", sql`btrim(${t.name}) <> ''`),
    check(
      "work_calendar_source_check",
      sql`${t.source} = 'MANUAL' or ${t.source} ~ '^KR-[0-9]{4}[.][0-9]{2}[.][0-9]{2}$'`,
    ),
  ],
);
