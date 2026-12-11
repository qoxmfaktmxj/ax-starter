import { z } from "zod";
import { workDate } from "./day-work";
import type { LeaveAccrualKind } from "./leave-accrual";

// 근로기준법 제61조 연차 사용촉진. 제1항은 1년 이상 권리, 제2항은 최초 1년 월별 권리다.
export const leavePromotionRules = [
  "ANNUAL",
  "FIRST_YEAR",
  "FIRST_YEAR_LATE",
] as const;
export type LeavePromotionRule = (typeof leavePromotionRules)[number];
export const leavePromotionSteps = ["FIRST", "SECOND"] as const;
export type LeavePromotionStep = (typeof leavePromotionSteps)[number];

export type LeavePromotionSchedule = {
  rule: LeavePromotionRule;
  // 1차 서면 촉구 법정 기간(시작일, 종료일 포함)
  firstStart: string;
  firstEnd: string;
  // 2차 사용시기 지정 통보 기한(포함)
  secondDeadline: string;
  // 권리 사용 기한(포함)
  expiresOn: string;
};

export const leavePromotionUsage = z.strictObject({
  date: workDate,
  minutes: z.number().int().min(1).max(1440),
});
export type LeavePromotionUsage = z.infer<typeof leavePromotionUsage>;
const usages = z
  .array(leavePromotionUsage)
  .min(1)
  .max(60)
  .refine((rows) => new Set(rows.map((row) => row.date)).size === rows.length, {
    message: "같은 날짜를 두 번 입력할 수 없습니다.",
  });
const id = z.uuid();
const rowVersion = z.number().int().positive();
const outsideReason = z.string().trim().min(1).max(300).optional();

export const leavePromotionCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("issueFirst"),
    requestId: id,
    entitlementId: id,
    outsideReason,
  }),
  z.strictObject({
    action: z.literal("acknowledge"),
    requestId: id,
    noticeId: id,
  }),
  z.strictObject({
    action: z.literal("submitPlan"),
    requestId: id,
    entitlementId: id,
    rowVersion,
    entries: usages,
  }),
  z.strictObject({
    action: z.literal("issueSecond"),
    requestId: id,
    entitlementId: id,
    rowVersion,
    designations: usages,
    outsideReason,
  }),
]);
export type LeavePromotionCommand = z.infer<typeof leavePromotionCommand>;

export const leavePromotionQuery = z.object({
  view: z.enum(["self", "manage"]).default("self"),
  stage: z.enum(["due", "all"]).default("due"),
});

export type LeavePromotionNotice = {
  id: string;
  step: LeavePromotionStep;
  issuedAt: string;
  issuedOn: string;
  windowStart: string;
  windowEnd: string;
  planDueOn: string | null;
  remainingMinutes: number;
  requiredMinutes: number | null;
  designations: LeavePromotionUsage[];
  inWindow: boolean;
  outsideReason: string | null;
  readAt: string | null;
};
export type LeavePromotionPlan = {
  entries: LeavePromotionUsage[];
  minutes: number;
  remainingMinutes: number;
  submittedAt: string;
  submittedOn: string;
  onTime: boolean;
};
export type LeavePromotionStatus =
  | "NOT_STARTED"
  | "IN_PROGRESS"
  | "MET"
  | "NOT_MET";
export type LeavePromotionAction =
  | "FIRST_UPCOMING"
  | "FIRST_DUE"
  | "FIRST_LATE"
  | "AWAIT_PLAN"
  | "SECOND_DUE"
  | "SECOND_LATE"
  | "COMPLETE"
  | "NO_BALANCE"
  | "EXPIRED";
export type LeavePromotionLot = {
  entitlementId: string;
  rowVersion: number;
  employee: { id: string; employeeNo: string; name: string; orgName: string };
  kind: LeaveAccrualKind;
  policyCode: string;
  validFrom: string;
  validThrough: string;
  minutes: number;
  remainingMinutes: number;
  schedule: LeavePromotionSchedule;
  notices: LeavePromotionNotice[];
  plan: LeavePromotionPlan | null;
  status: LeavePromotionStatus;
  nextAction: LeavePromotionAction;
  dueOn: string | null;
};
export type LeavePromotionWorkspace = {
  today: string;
  canManage: boolean;
  canSelf: boolean;
  view: "self" | "manage";
  lots: LeavePromotionLot[];
};

// 급여 등 후속 업무가 읽는 미사용 연차 산정 근거. 금액은 계산하지 않는다.
export const leaveExpiryBasisQuery = z
  .object({
    view: z.enum(["self", "manage"]).default("manage"),
    employeeId: id.optional(),
    from: workDate,
    to: workDate,
  })
  .refine((value) => value.from <= value.to, {
    path: ["to"],
    message: "조회 종료일은 시작일 이후여야 합니다.",
  });
export type LeaveExpiryDailyMinutesSource =
  | "ACCRUAL_REVIEW"
  | "PART_TIME_HOURS"
  | "UNKNOWN";
export type LeaveExpiryBasis = {
  entitlementId: string;
  employeeId: string;
  employeeNo: string;
  orgId: string;
  kind: LeaveAccrualKind;
  policyCode: string;
  validFrom: string;
  validThrough: string;
  minutes: number;
  manualOffsetMinutes: number;
  usedMinutes: number;
  pendingMinutes: number;
  unusedMinutes: number;
  dailyMinutes: number | null;
  dailyMinutesSource: LeaveExpiryDailyMinutesSource;
  // 1일 소정근로시간으로 나눈 일수. 환산 근거가 없으면 null이다.
  unusedDays: number | null;
  promotion: {
    status: LeavePromotionStatus;
    firstIssuedOn: string | null;
    firstInWindow: boolean | null;
    planSubmittedOn: string | null;
    planOnTime: boolean | null;
    secondIssuedOn: string | null;
    secondInWindow: boolean | null;
  };
  // 예약 중인 휴가가 남아 있으면 확정하지 않고 null이다.
  payoutRequired: boolean | null;
  ruleVersion: string;
};
export type LeaveExpiryBasisList = {
  today: string;
  from: string;
  to: string;
  items: LeaveExpiryBasis[];
};
