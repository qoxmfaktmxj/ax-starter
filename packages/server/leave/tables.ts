import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { leaveStatuses, type LeaveSegment } from "../../contracts/leave";
import { appUsers, employees, organizations } from "../db/schema";

export const leaveStatus = pgEnum("leave_status", leaveStatuses);
export const leavePolicies = pgTable(
  "leave_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    year: integer("year").notNull(),
    code: varchar("code", { length: 20 }).notNull(),
    name: varchar("name", { length: 50 }).notNull(),
    unit: integer("unit").notNull(),
  },
  (t) => [
    unique("leave_policy_year_code_key").on(t.year, t.code),
    check("leave_policy_valid_unit", sql`${t.unit} between 1 and 720`),
  ],
);

export const leaveGrants = pgTable(
  "leave_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => leavePolicies.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    minutes: integer("minutes").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("leave_grants_employee_policy_idx").on(t.employeeId, t.policyId),
    check("leave_grant_positive", sql`${t.minutes} > 0`),
  ],
);

export const leaveRequests = pgTable(
  "leave_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => leavePolicies.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    date: date("leave_date").notNull(),
    start: varchar("start", { length: 5 }).notNull(),
    end: varchar("end", { length: 5 }).notNull(),
    // 근무일 기준 익일 여부. 익일 퇴근 근무의 자정 이후 휴가에만 1이다.
    startDayOffset: smallint("start_day_offset").notNull().default(0),
    endDayOffset: smallint("end_day_offset").notNull().default(0),
    minutes: integer("minutes").notNull(),
    segments: jsonb("segments").$type<LeaveSegment[]>().notNull(),
    carryMinutes: integer("carry_minutes").notNull().default(0),
    reason: varchar("reason", { length: 300 }).notNull(),
    status: leaveStatus("status").notNull().default("PENDING"),
    rowVersion: integer("row_version").notNull().default(1),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("leave_requests_employee_date_idx").on(t.employeeId, t.date),
    index("leave_requests_org_date_idx").on(t.orgId, t.date),
    check("leave_request_positive", sql`${t.minutes} > 0`),
    check(
      "leave_request_day_offsets",
      sql`${t.startDayOffset} in (0, 1) and ${t.endDayOffset} in (0, 1)`,
    ),
    check(
      "leave_request_valid_carry",
      sql`${t.carryMinutes} between 0 and ${t.minutes}`,
    ),
  ],
);

export const leaveCarryovers = pgTable(
  "leave_carryovers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    sourcePolicyId: uuid("source_policy_id")
      .notNull()
      .references(() => leavePolicies.id),
    targetPolicyId: uuid("target_policy_id")
      .notNull()
      .references(() => leavePolicies.id),
    minutes: integer("minutes").notNull(),
    limitMinutes: integer("limit_minutes").notNull(),
    validThrough: date("valid_through").notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    executedAt: timestamp("executed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("leave_carryover_employee_source_key").on(
      t.employeeId,
      t.sourcePolicyId,
    ),
    unique("leave_carryover_employee_target_key").on(
      t.employeeId,
      t.targetPolicyId,
    ),
    check(
      "leave_carryover_valid_minutes",
      sql`${t.minutes} > 0 and ${t.minutes} <= ${t.limitMinutes}`,
    ),
    check(
      "leave_carryover_distinct_policies",
      sql`${t.sourcePolicyId} <> ${t.targetPolicyId}`,
    ),
  ],
);
