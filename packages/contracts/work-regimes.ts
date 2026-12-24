import { z } from "zod";
import { workDate } from "./day-work";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const evidenceRef = z.string().trim().min(1).max(160);
const minutesPerDay = z.number().int().min(0).max(1440);
const window = z.strictObject({ start: clock, end: clock });
export const workRegimeEvidenceSegment = z
  .strictObject({
    start: z.number().min(0).max(1440),
    end: z.number().min(0).max(1440),
  })
  .refine(({ start, end }) => start < end);
export type WorkRegimeEvidenceSegment = z.infer<
  typeof workRegimeEvidenceSegment
>;
export const workRegimeKinds = [
  "SELECTIVE_STANDARD",
  "SELECTIVE_RND",
  "FLEXIBLE_2_WEEK",
  "FLEXIBLE_3_MONTH",
  "FLEXIBLE_6_MONTH",
] as const;
export const workRegimeKind = z.enum(workRegimeKinds);
export type WorkRegimeKind = (typeof workRegimeKinds)[number];
export const workRegimeLabels: Record<WorkRegimeKind, string> = {
  SELECTIVE_STANDARD: "선택근로",
  SELECTIVE_RND: "연구개발 선택근로",
  FLEXIBLE_2_WEEK: "2주 이내 탄력근로",
  FLEXIBLE_3_MONTH: "3개월 이내 탄력근로",
  FLEXIBLE_6_MONTH: "3개월 초과 탄력근로",
};

export const workRegimePlanDay = z.strictObject({
  date: workDate,
  start: clock,
  end: clock,
  breakStart: clock.nullable().optional(),
  breakEnd: clock.nullable().optional(),
  notifiedOn: workDate.nullable().optional(),
});
export const workRegimeAssignment = z.strictObject({
  kind: workRegimeKind,
  from: workDate,
  to: workDate,
  agreementRef: evidenceRef.nullable().optional(),
  agreementDate: workDate.nullable().optional(),
  workRulesRef: evidenceRef.nullable().optional(),
  wageProtectionRef: evidenceRef.nullable().optional(),
  wageProtectionMethod: z
    .enum(["FILED", "REPRESENTATIVE_AGREEMENT"])
    .nullable()
    .optional(),
  eligibilityConfirmed: z.boolean(),
  standardDayMinutes: minutesPerDay.positive().nullable().optional(),
  agreedTotalMinutes: z
    .number()
    .int()
    .positive()
    .max(1440 * 185)
    .nullable()
    .optional(),
  coreWindow: window.nullable().optional(),
  flexWindow: window.nullable().optional(),
  days: z.array(workRegimePlanDay).min(1).max(185),
});

export const workRegimeFact = z.strictObject({
  date: workDate,
  actualMinutes: minutesPerDay,
  paidAbsenceMinutes: minutesPerDay,
  approvedAbsenceMinutes: minutesPerDay.optional(),
  workedSegments: z.array(workRegimeEvidenceSegment).max(1440).optional(),
  approvedAbsenceSegments: z
    .array(workRegimeEvidenceSegment)
    .max(1440)
    .optional(),
  status: z.enum(["CONFIRMED", "PENDING"]),
  first: z.iso.datetime({ offset: true }).nullable().optional(),
  last: z.iso.datetime({ offset: true }).nullable().optional(),
});

export const assignWorkRegimeCommand = z.strictObject({
  requestId: z.uuid(),
  employeeNo: z.string().min(1).max(20),
  assignment: workRegimeAssignment,
});
export const workRegimeReviewResolution = z.strictObject({
  acceptedIssueCodes: z
    .array(z.string().trim().min(1).max(80))
    .min(1)
    .max(30)
    .refine((codes) => new Set(codes).size === codes.length),
  actionMemo: z.string().trim().min(1).max(2000),
  payrollReviewMemo: z.string().trim().min(1).max(2000),
});
export const closeWorkRegimeCommand = z.strictObject({
  requestId: z.uuid(),
  employeeNo: z.string().min(1).max(20),
  assignmentId: z.uuid(),
  version: z.string().length(64),
  reviewResolution: workRegimeReviewResolution.optional(),
});

export type WorkRegimeAssignment = z.infer<typeof workRegimeAssignment>;
export type WorkRegimePlanDay = z.infer<typeof workRegimePlanDay>;
export type WorkRegimeFact = z.infer<typeof workRegimeFact>;
export type WorkRegimeDayFact = WorkRegimeFact;
export type WorkRegimeReviewResolution = z.infer<
  typeof workRegimeReviewResolution
>;
export type WorkRegimeIssue = {
  code: string;
  message: string;
  date?: string;
  severity: "NOTICE" | "REVIEW" | "BLOCKING";
  uncoveredWindows?: WorkRegimeEvidenceSegment[];
};
export type WorkRegimeTotals = {
  plannedMinutes: number;
  actualMinutes: number;
  paidAbsenceMinutes: number;
  approvedAbsenceMinutes: number;
  creditedMinutes: number;
  plannedDayExcessMinutes: number;
  referenceMinutes: number;
  referenceExcessMinutes: number;
};
export type WorkRegimeSlice = WorkRegimeTotals & {
  from: string;
  to: string;
  complete: boolean;
};
export type WorkRegimeSettlement = WorkRegimeTotals & {
  kind: WorkRegimeKind;
  status: "PROVISIONAL" | "REVIEW_REQUIRED" | "READY_FOR_REVIEW";
  effectiveFrom: string;
  effectiveTo: string;
  agreedTotalMinutes: number | null;
  agreedWorkExcessMinutes: number | null;
  shortEmployment: boolean;
  periodMonths: (WorkRegimeSlice & { month: string })[];
  monthlyReviews: WorkRegimeSlice[];
  issues: WorkRegimeIssue[];
  reviewableIssueCodes: string[];
  blockingIssueCodes: string[];
};
export type WorkRegimeReview = WorkRegimeSettlement & {
  assignmentId: string;
  from: string;
  to: string;
  version: string;
  closedAt: string | null;
  facts: WorkRegimeFact[];
  canClose: boolean;
  canCloseWithReview: boolean;
  reviewResolution?: WorkRegimeReviewResolution;
};
export type WorkRegimeWorkspace = {
  employeeNo: string;
  name: string;
  today: string;
  canManage: boolean;
  self: boolean;
  assignments: { id: string; assignment: WorkRegimeAssignment }[];
  review: WorkRegimeReview | null;
};
