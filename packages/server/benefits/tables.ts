import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { appUsers, employees, organizations } from "../db/schema";
import type {
  BenefitPayrollKind,
  BenefitStatus,
  BenefitCycle,
} from "../../contracts/benefits";

export const benefitPolicies = pgTable(
  "benefit_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").references(() => organizations.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    limitAmount: integer("limit_amount").notNull(),
    cycle: text("budget_cycle").$type<BenefitCycle>().notNull().default("ONCE"),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    active: boolean("active").notNull().default(true),
    payrollKind: text("payroll_kind").$type<BenefitPayrollKind>(),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    uniqueIndex("benefit_policy_global_code")
      .on(t.code)
      .where(sql`${t.orgId} is null`),
    uniqueIndex("benefit_policy_org_code")
      .on(t.orgId, t.code)
      .where(sql`${t.orgId} is not null`),
    check(
      "benefit_policy_valid",
      sql`${t.startsOn} <= ${t.endsOn} and ${t.limitAmount} between 1 and 1000000000`,
    ),
    check(
      "benefit_policy_cycle",
      sql`${t.cycle} in ('ONCE','MONTHLY','ANNUAL')`,
    ),
    check(
      "benefit_policy_payroll_kind_valid",
      sql`${t.payrollKind} in ('earning', 'companyDeduction')`,
    ),
  ],
);

export const benefitRequests = pgTable(
  "benefit_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => benefitPolicies.id),
    policyVersion: integer("policy_version").notNull(),
    budgetPeriod: text("budget_period"),
    benefitName: text("benefit_name").notNull(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    limitAmount: integer("limit_amount").notNull(),
    amount: integer("amount").notNull(),
    description: text("description").notNull(),
    status: text("status").$type<BenefitStatus>().notNull().default("PENDING"),
    approvedAmount: integer("approved_amount"),
    payrollKind: text("payroll_kind").$type<BenefitPayrollKind>(),
    payrollMonth: text("payroll_month"),
    reason: text("reason"),
    rowVersion: integer("row_version").notNull().default(1),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: uuid("decided_by").references(() => appUsers.id),
  },
  (t) => [
    uniqueIndex("benefit_request_live_policy")
      .on(t.employeeId, t.policyId)
      .where(
        sql`${t.budgetPeriod} is null and ${t.status} in ('PENDING', 'APPROVED')`,
      ),
    index("benefit_request_budget_usage").on(
      t.employeeId,
      t.policyId,
      t.budgetPeriod,
    ),
    check(
      "benefit_request_budget_period",
      sql`${t.budgetPeriod} is null or ${t.budgetPeriod} ~ '^[0-9]{4}(-(0[1-9]|1[0-2]))?$'`,
    ),
    index("benefit_request_org_queue").on(t.orgId, t.status, t.submittedAt),
    index("benefit_request_employee_history").on(t.employeeId, t.submittedAt),
    index("benefit_request_payroll_month")
      .on(t.orgId, t.payrollMonth, t.employeeId)
      .where(sql`${t.status} = 'APPROVED' and ${t.payrollMonth} is not null`),
    check(
      "benefit_request_payroll_valid",
      sql`
      (${t.payrollKind} is null or ${t.payrollKind} in ('earning', 'companyDeduction'))
      and ((${t.status} = 'APPROVED' and ${t.payrollKind} is not null) = (${t.payrollMonth} is not null))
      and (${t.payrollMonth} is null or ${t.payrollMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
    `,
    ),
    check(
      "benefit_request_amount_valid",
      sql`${t.amount} between 1 and ${t.limitAmount}`,
    ),
    check(
      "benefit_request_decision_valid",
      sql`
    (${t.status} = 'PENDING' and ${t.approvedAmount} is null and ${t.reason} is null and ${t.decidedAt} is null and ${t.decidedBy} is null)
    or (${t.status} = 'APPROVED' and ${t.approvedAmount} is not null and ${t.approvedAmount} between 1 and ${t.amount} and ${t.reason} is null and ${t.decidedAt} is not null and ${t.decidedBy} is not null)
    or (${t.status} = 'REJECTED' and ${t.approvedAmount} is null and ${t.reason} is not null and ${t.decidedAt} is not null and ${t.decidedBy} is not null)
    or (${t.status} = 'WITHDRAWN' and ${t.approvedAmount} is null and ${t.reason} is null and ${t.decidedAt} is not null and ${t.decidedBy} is not null)
  `,
    ),
  ],
);

export const benefitCommands = pgTable("benefit_commands", {
  requestId: uuid("request_id").primaryKey(),
  actorId: uuid("actor_id")
    .notNull()
    .references(() => appUsers.id),
  action: text("action").notNull(),
  signature: text("signature").notNull(),
  resultId: uuid("result_id").notNull(),
});
