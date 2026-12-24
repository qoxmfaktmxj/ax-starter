import { z } from "zod";
import { workDate } from "./day-work";

export const leaveAccrualKinds = ["FIRST_YEAR_MONTHLY", "ANNUAL"] as const;
export type LeaveAccrualKind = (typeof leaveAccrualKinds)[number];
export const leaveAccrualLabels: Record<LeaveAccrualKind, string> = {
  FIRST_YEAR_MONTHLY: "첫해 월 개근 연차",
  ANNUAL: "연 단위 연차",
};

export const leaveAccrualDeemedKinds = [
  "WORK_INJURY",
  "MATERNITY",
  "STATUTORY_CHILDCARE_LEAVE",
  "CHILDCARE_SHORT_WORK",
  "PREGNANCY_SHORT_WORK",
] as const;

export const leaveAccrualReviewConditions = [
  "NONSTANDARD_CALENDAR",
  "CONTINUITY_UNCERTAIN",
  "SUSPENDED_WORK_OBLIGATION",
  "VARIABLE_HOURS",
  "TRANSITION_RULE",
] as const;

const monthDayCount = z.number().int().min(0).max(31);
export const leaveAccrualMonth = z.strictObject({
  periodStart: workDate,
  periodEnd: workDate,
  scheduledDays: monthDayCount,
  attendedDays: monthDayCount,
  deemedDays: monthDayCount,
  confirmedAbsentDays: monthDayCount,
  unconfirmedDays: monthDayCount,
  deemedEvidence: z
    .array(
      z.strictObject({
        kind: z.enum(leaveAccrualDeemedKinds),
        days: monthDayCount.positive(),
        reference: z.string().trim().min(1).max(160),
        startedOn: workDate.optional(),
      }),
    )
    .max(31)
    .optional(),
});
export type LeaveAccrualMonth = z.infer<typeof leaveAccrualMonth>;

export const leaveAccrualSchedule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("FULL_TIME"),
    standardDailyMinutes: z.number().int().min(1).max(480),
  }),
  z.strictObject({
    kind: z.literal("PART_TIME"),
    scheduledMinutes4Weeks: z.number().int().min(1).max(40320),
    referenceMinutes4Weeks: z.number().int().min(1).max(40320),
  }),
  z.strictObject({ kind: z.literal("UNKNOWN") }),
]);
export type LeaveAccrualSchedule = z.infer<typeof leaveAccrualSchedule>;

export const leaveAccrualInput = z
  .strictObject({
    kind: z.enum(leaveAccrualKinds),
    cycle: z.number().int().min(1).max(100),
    hireDate: workDate,
    asOf: workDate,
    eligibility: z.enum(["APPLICABLE", "EXCLUDED", "UNKNOWN"]),
    employedOnGrantDate: z.boolean().nullable(),
    schedule: leaveAccrualSchedule,
    months: z.array(leaveAccrualMonth).max(12),
    reviewConditions: z
      .array(z.enum(leaveAccrualReviewConditions))
      .max(5)
      .optional(),
  })
  .refine((input) => input.kind !== "FIRST_YEAR_MONTHLY" || input.cycle <= 11, {
    path: ["cycle"],
    message: "첫해 월별 연차는 1~11회차입니다.",
  });
export type LeaveAccrualInput = z.infer<typeof leaveAccrualInput>;

export type LeaveAccrualPeriod = { periodStart: string; periodEnd: string };
export type LeaveAccrualWindow = LeaveAccrualPeriod & {
  validFrom: string;
  validThrough: string;
  assessmentMonths: LeaveAccrualPeriod[];
};
export type LeaveAccrualStatus =
  | "ELIGIBLE"
  | "FUTURE"
  | "EXPIRED"
  | "NO_ENTITLEMENT"
  | "REVIEW_REQUIRED";
export type LeaveAccrualReason = {
  code: string;
  message: string;
  periodStart?: string;
};
export type LeaveAccrualResult = {
  kind: LeaveAccrualKind;
  cycle: number;
  ruleVersion: string;
  periodStart: string | null;
  periodEnd: string | null;
  validFrom: string | null;
  validThrough: string | null;
  status: LeaveAccrualStatus;
  days: number | null;
  minutes: number | null;
  scheduledDays: number | null;
  attendedDays: number | null;
  deemedDays: number | null;
  confirmedAbsentDays: number | null;
  unconfirmedDays: number | null;
  qualifyingMonths: number | null;
  reasons: LeaveAccrualReason[];
};
