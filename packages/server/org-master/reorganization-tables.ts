import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  reorganizationStatuses,
  type ReorganizationChange,
} from "../../contracts/reorganization";
import type { OrgSnapshot } from "../../core/reorganization";
import { appUsers } from "../db/schema";
import { hrBasis } from "../hr-register/tables";

export const reorganizationStatus = pgEnum(
  "hr_reorganization_status",
  reorganizationStatuses,
);

export const reorganizations = pgTable(
  "hr_reorganizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: varchar("title", { length: 120 }).notNull(),
    effectiveOn: date("effective_on").notNull(),
    reasonId: uuid("reason_id").references(() => hrBasis.id),
    status: reorganizationStatus("status").notNull().default("DRAFT"),
    failure: varchar("failure", { length: 300 }),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    confirmedBy: uuid("confirmed_by").references(() => appUsers.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => appUsers.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
  },
  (t) => [
    index("hr_reorganizations_status_date").on(t.status, t.effectiveOn),
    check(
      "hr_reorganizations_confirm_actor",
      sql`(${t.confirmedAt} is null) = (${t.confirmedBy} is null)`,
    ),
    check(
      "hr_reorganizations_cancel_actor",
      sql`(${t.cancelledAt} is null) = (${t.cancelledBy} is null)`,
    ),
  ],
);

// 부서 변경 전 값은 적용할 때 저장하고 과거 조직도를 되돌릴 때 사용한다.
export const reorganizationChanges = pgTable(
  "hr_reorganization_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => reorganizations.id),
    seq: integer("seq").notNull(),
    change: jsonb("change").$type<ReorganizationChange>().notNull(),
    before: jsonb("before_unit").$type<OrgSnapshot>(),
  },
  (t) => [unique("hr_reorganization_changes_seq").on(t.planId, t.seq)],
);
