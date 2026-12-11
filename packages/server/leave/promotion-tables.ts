import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  LeavePromotionStep,
  LeavePromotionUsage,
} from "../../contracts/leave-promotion";
import { appUsers, employees, organizations } from "../db/schema";
import { leaveStatutoryEntitlements } from "./accrual-tables";

// 법정 권리 한 건의 사용촉진 진행. rowVersion만 바뀌고 통보/열람/계획은 추가만 한다.
export const leavePromotionCases = pgTable(
  "leave_promotion_cases",
  {
    entitlementId: uuid("entitlement_id")
      .primaryKey()
      .references(() => leaveStatutoryEntitlements.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    rowVersion: integer("row_version").notNull().default(1),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("leave_promotion_case_employee_idx").on(t.employeeId)],
);

export const leavePromotionNotices = pgTable(
  "leave_promotion_notices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entitlementId: uuid("entitlement_id")
      .notNull()
      .references(() => leavePromotionCases.entitlementId),
    step: varchar("step", { length: 10 }).$type<LeavePromotionStep>().notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    issuedOn: date("issued_on").notNull(),
    windowStart: date("window_start").notNull(),
    windowEnd: date("window_end").notNull(),
    planDueOn: date("plan_due_on"),
    remainingMinutes: integer("remaining_minutes").notNull(),
    requiredMinutes: integer("required_minutes"),
    designations: jsonb("designations")
      .$type<LeavePromotionUsage[]>()
      .notNull()
      .default([]),
    inWindow: boolean("in_window").notNull(),
    outsideReason: varchar("outside_reason", { length: 300 }),
    issuedBy: uuid("issued_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    unique("leave_promotion_notice_step_key").on(t.entitlementId, t.step),
    check("leave_promotion_notice_step", sql`${t.step} in ('FIRST','SECOND')`),
    check(
      "leave_promotion_notice_reason",
      sql`${t.inWindow} or ${t.outsideReason} is not null`,
    ),
    check(
      "leave_promotion_notice_shape",
      sql`(${t.step} = 'FIRST' and ${t.planDueOn} is not null) or (${t.step} = 'SECOND' and ${t.requiredMinutes} is not null)`,
    ),
    check("leave_promotion_notice_minutes", sql`${t.remainingMinutes} > 0`),
  ],
);

export const leavePromotionReads = pgTable("leave_promotion_reads", {
  noticeId: uuid("notice_id")
    .primaryKey()
    .references(() => leavePromotionNotices.id),
  employeeId: uuid("employee_id")
    .notNull()
    .references(() => employees.id),
  readBy: uuid("read_by")
    .notNull()
    .references(() => appUsers.id),
  readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
});

export const leavePromotionPlans = pgTable(
  "leave_promotion_plans",
  {
    entitlementId: uuid("entitlement_id")
      .primaryKey()
      .references(() => leavePromotionCases.entitlementId),
    noticeId: uuid("notice_id")
      .notNull()
      .references(() => leavePromotionNotices.id),
    entries: jsonb("entries").$type<LeavePromotionUsage[]>().notNull(),
    minutes: integer("minutes").notNull(),
    remainingMinutes: integer("remaining_minutes").notNull(),
    submittedOn: date("submitted_on").notNull(),
    onTime: boolean("on_time").notNull(),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => appUsers.id),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [check("leave_promotion_plan_minutes", sql`${t.minutes} > 0`)],
);
