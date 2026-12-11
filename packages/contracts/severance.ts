import { z } from "zod";
import { workDate } from "./day-work";

const evidenceRef = z.string().trim().min(1).max(160);
const won = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const currencyEvidence = { amount: won, evidenceRef };
const periodEvidence = { from: workDate, to: workDate, ...currencyEvidence };
export const severanceExclusionReasons = [
  "PROBATION",
  "EMPLOYER_SHUTDOWN",
  "MATERNITY",
  "WORK_INJURY",
  "STATUTORY_CHILDCARE_LEAVE",
  "LABOR_DISPUTE",
  "UNPAID_PUBLIC_DUTY",
  "APPROVED_NONWORK_LEAVE",
  "CHILDCARE_SHORT_WORK",
  "FAMILY_CARE",
] as const;
const serviceExclusionPeriod = {
  from: workDate,
  to: workDate,
  evidenceRef,
  protectedPeriodExcluded: z.literal(false),
};
export const severanceServiceExclusion = z.discriminatedUnion("reason", [
  z.strictObject({
    ...serviceExclusionPeriod,
    reason: z.literal("AGREED_PERSONAL_LEAVE"),
    basis: z.enum(["COLLECTIVE_AGREEMENT", "WORK_RULES"]),
  }),
  z.strictObject({
    ...serviceExclusionPeriod,
    reason: z.literal("BELOW_15_HOURS"),
    basis: z.literal("RETIREMENT_BENEFIT_ACT_ARTICLE_4"),
    scheduledMinutes4Weeks: z.number().int().min(0).max(3599),
  }),
]);
export type SeveranceServiceExclusion = z.infer<
  typeof severanceServiceExclusion
>;
export const severanceEvidence = z.strictObject({
  plan: z.enum(["STATUTORY", "DB", "DC", "UNKNOWN"]),
  continuityConfirmed: z.boolean(),
  serviceEvidenceRef: evidenceRef.optional(),
  scheduledMinutes4Weeks: z.number().int().min(0).max(40320).nullable(),
  stableWorkingHours: z.boolean(),
  serviceExclusions: z.array(severanceServiceExclusion).max(366).optional(),
  wagePeriods: z.array(z.strictObject(periodEvidence)).max(92),
  excludedPeriods: z
    .array(
      z.strictObject({
        ...periodEvidence,
        reason: z.enum(severanceExclusionReasons),
      }),
    )
    .max(92),
  bonus: z.strictObject(currencyEvidence).nullable(),
  annualLeaveAllowance: z.strictObject(currencyEvidence).nullable(),
  ordinaryDailyWage: z
    .strictObject({
      amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
      evidenceRef,
    })
    .nullable(),
});
export type SeveranceEvidence = z.infer<typeof severanceEvidence>;
export type SeveranceInput = {
  hireDate: string;
  lastEmploymentDate: string;
  evidence: SeveranceEvidence;
};
export type SeveranceWindow = {
  eventDate: string;
  periodStart: string;
  periodEnd: string;
  baseDays: number;
};
export type SeveranceIssue = { code: string; message: string };
export type SeveranceResult = {
  status: "CALCULATED" | "INELIGIBLE" | "REVIEW_REQUIRED";
  serviceDays: number | null;
  totalServiceDays?: number | null;
  serviceExcludedDays?: number | null;
  eventDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  baseDays: number | null;
  excludedDays: number | null;
  averageDays: number | null;
  ordinaryPeriodWages: string | null;
  excludedWages: string | null;
  bonusIncluded: string | null;
  annualLeaveAllowanceIncluded: string | null;
  averageDailyWage: string | null;
  ordinaryDailyWage: string | null;
  basis: "AVERAGE" | "ORDINARY" | null;
  grossWon: string | null;
  issues: SeveranceIssue[];
  ruleVersion: string;
};
