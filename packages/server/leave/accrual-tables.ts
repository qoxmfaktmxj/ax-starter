import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { LeaveAccrualReviewSnapshot } from "../../contracts/leave-accrual-workspace";
import { appUsers, employees, organizations } from "../db/schema";
import { leaveGrants, leavePolicies, leaveRequests } from "./tables";

export const leaveAccrualReviews = pgTable(
  "leave_accrual_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => leavePolicies.id),
    version: text("version").notNull(),
    snapshot: jsonb("snapshot").$type<LeaveAccrualReviewSnapshot>().notNull(),
    reviewedBy: uuid("reviewed_by")
      .notNull()
      .references(() => appUsers.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("leave_accrual_review_employee_idx").on(t.employeeId, t.reviewedAt),
  ],
);

export const leaveStatutoryEntitlements = pgTable(
  "leave_statutory_entitlements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    reviewId: uuid("review_id")
      .notNull()
      .unique()
      .references(() => leaveAccrualReviews.id),
    policyCode: varchar("policy_code", { length: 20 }).notNull(),
    kind: text("kind").$type<LeaveAccrualReviewSnapshot["kind"]>().notNull(),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    validFrom: date("valid_from").notNull(),
    validThrough: date("valid_through").notNull(),
    minutes: integer("minutes").notNull(),
    manualOffsetMinutes: integer("manual_offset_minutes").notNull().default(0),
    postedBy: uuid("posted_by")
      .notNull()
      .references(() => appUsers.id),
    postedAt: timestamp("posted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("statutory_entitlement_employee_period").on(
      t.employeeId,
      t.kind,
      t.periodStart,
      t.periodEnd,
    ),
    index("statutory_entitlement_available_idx").on(
      t.employeeId,
      t.policyCode,
      t.validFrom,
      t.validThrough,
    ),
    check(
      "statutory_entitlement_kind_valid",
      sql`${t.kind} in ('FIRST_YEAR_MONTHLY','ANNUAL')`,
    ),
    check(
      "statutory_entitlement_dates_valid",
      sql`${t.periodStart} <= ${t.periodEnd} and ${t.periodEnd} < ${t.validFrom} and ${t.validFrom} <= ${t.validThrough}`,
    ),
    check(
      "statutory_entitlement_amount_valid",
      sql`${t.minutes} > 0 and ${t.manualOffsetMinutes} between 0 and ${t.minutes}`,
    ),
  ],
);

export const leaveStatutoryManualMatches = pgTable(
  "leave_statutory_manual_matches",
  {
    entitlementId: uuid("entitlement_id")
      .notNull()
      .references(() => leaveStatutoryEntitlements.id),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => leaveGrants.id),
    minutes: integer("minutes").notNull(),
    transferredMinutes: integer("transferred_minutes").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.entitlementId, t.grantId] }),
    index("statutory_manual_match_grant_idx").on(t.grantId),
    check("statutory_manual_match_minutes_valid", sql`${t.minutes} > 0`),
    check(
      "statutory_manual_match_transferred_valid",
      sql`${t.transferredMinutes} between 0 and ${t.minutes}`,
    ),
  ],
);

export const leaveStatutoryAllocations = pgTable(
  "leave_statutory_allocations",
  {
    entitlementId: uuid("entitlement_id")
      .notNull()
      .references(() => leaveStatutoryEntitlements.id),
    requestId: uuid("request_id")
      .notNull()
      .references(() => leaveRequests.id),
    minutes: integer("minutes").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.entitlementId, t.requestId] }),
    index("statutory_allocation_request_idx").on(t.requestId),
    check("statutory_allocation_minutes_valid", sql`${t.minutes} > 0`),
  ],
);
