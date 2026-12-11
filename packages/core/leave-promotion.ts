import type { LeaveAccrualKind } from "../contracts/leave-accrual";
import type {
  LeavePromotionAction,
  LeavePromotionSchedule,
  LeavePromotionStatus,
} from "../contracts/leave-promotion";
import { shiftDay } from "./day-work";

export const leavePromotionRuleVersion = "KR-LSA61-2026-12-10-v1";
// 근로기준법 제61조: 촉구를 받은 때부터 10일 이내에 근로자가 사용시기를 통보한다.
const replyDays = 10;

// 월 단위로 거슬러 계산한다. 해당 월에 같은 날이 없으면 그 달 말일로 맞춘다.
function monthsBefore(day: string, months: number) {
  const [year, month, date] = day.split("-").map(Number);
  const index = year * 12 + (month - 1) - months;
  const targetYear = Math.floor(index / 12);
  const targetMonth = index % 12;
  const last = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth, Math.min(date, last)))
    .toISOString()
    .slice(0, 10);
}

// 기간이 끝나는 시점은 사용 기한 다음 날 0시다. "N개월 전까지"는 그 기준일의 전날까지다.
export function leavePromotionSchedule(
  kind: LeaveAccrualKind,
  validFrom: string,
  validThrough: string,
): LeavePromotionSchedule {
  const end = shiftDay(validThrough, 1);
  if (kind === "ANNUAL") {
    const firstStart = monthsBefore(end, 6);
    return {
      rule: "ANNUAL",
      firstStart,
      firstEnd: shiftDay(firstStart, 9),
      secondDeadline: shiftDay(monthsBefore(end, 2), -1),
      expiresOn: validThrough,
    };
  }
  const firstStart = monthsBefore(end, 3);
  const firstEnd = shiftDay(firstStart, 9);
  // 제61조제2항제1호 단서: 1차 촉구 뒤에 발생한 휴가는 1개월 전 기준 5일 이내, 10일 전까지 지정한다.
  if (validFrom > firstEnd) {
    const lateStart = monthsBefore(end, 1);
    return {
      rule: "FIRST_YEAR_LATE",
      firstStart: lateStart,
      firstEnd: shiftDay(lateStart, 4),
      secondDeadline: shiftDay(end, -11),
      expiresOn: validThrough,
    };
  }
  return {
    rule: "FIRST_YEAR",
    firstStart,
    firstEnd,
    secondDeadline: shiftDay(monthsBefore(end, 1), -1),
    expiresOn: validThrough,
  };
}

export function planDueOn(issuedOn: string) {
  return shiftDay(issuedOn, replyDays);
}

// 근로자가 계획을 제출했으면 그날부터, 아니면 회신 기한 다음 날부터 2차 지정을 할 수 있다.
export function secondWindowStart(
  firstPlanDueOn: string,
  plan: { submittedOn: string } | null | undefined,
) {
  return plan ? plan.submittedOn : shiftDay(firstPlanDueOn, 1);
}

type PlanState = { onTime: boolean; minutes: number; remainingMinutes: number };
const planCovers = (plan?: PlanState | null) =>
  Boolean(plan?.onTime && plan.minutes >= plan.remainingMinutes);

export function secondRequiredMinutes(
  remainingMinutes: number,
  plan: { onTime: boolean; minutes: number } | null | undefined,
) {
  return Math.max(0, remainingMinutes - (plan?.onTime ? plan.minutes : 0));
}

export function assessLeavePromotion(input: {
  schedule: LeavePromotionSchedule;
  today: string;
  first?: { inWindow: boolean } | null;
  plan?: PlanState | null;
  second?: { inWindow: boolean } | null;
}): LeavePromotionStatus {
  const { schedule, today, first, plan, second } = input;
  if (!first) return today > schedule.firstEnd ? "NOT_MET" : "NOT_STARTED";
  if (!first.inWindow) return "NOT_MET";
  if (planCovers(plan)) return "MET";
  if (second) return second.inWindow ? "MET" : "NOT_MET";
  return today > schedule.secondDeadline ? "NOT_MET" : "IN_PROGRESS";
}

export function nextLeavePromotionAction(input: {
  schedule: LeavePromotionSchedule;
  today: string;
  remainingMinutes: number;
  first?: { planDueOn: string | null } | null;
  plan?: PlanState | null;
  second?: object | null;
}): { action: LeavePromotionAction; dueOn: string | null } {
  const { schedule, today, remainingMinutes, first, plan, second } = input;
  if (today > schedule.expiresOn) return { action: "EXPIRED", dueOn: null };
  if (second || planCovers(plan)) return { action: "COMPLETE", dueOn: null };
  if (!first) {
    if (remainingMinutes <= 0) return { action: "NO_BALANCE", dueOn: null };
    if (today < schedule.firstStart)
      return { action: "FIRST_UPCOMING", dueOn: schedule.firstEnd };
    if (today <= schedule.firstEnd)
      return { action: "FIRST_DUE", dueOn: schedule.firstEnd };
    return { action: "FIRST_LATE", dueOn: null };
  }
  if (!plan && first.planDueOn && today <= first.planDueOn)
    return { action: "AWAIT_PLAN", dueOn: first.planDueOn };
  if (today <= schedule.secondDeadline)
    return { action: "SECOND_DUE", dueOn: schedule.secondDeadline };
  return { action: "SECOND_LATE", dueOn: null };
}

export function leaveExpiryBasis(input: {
  minutes: number;
  manualOffsetMinutes: number;
  usedMinutes: number;
  pendingMinutes: number;
  dailyMinutes: number | null;
  promotionStatus: LeavePromotionStatus;
}) {
  const unusedMinutes = Math.max(
    0,
    input.minutes -
      input.manualOffsetMinutes -
      input.usedMinutes -
      input.pendingMinutes,
  );
  const unusedDays = input.dailyMinutes
    ? Math.round((unusedMinutes / input.dailyMinutes) * 1000) / 1000
    : null;
  const payoutRequired =
    input.pendingMinutes > 0
      ? null
      : unusedMinutes > 0 && input.promotionStatus !== "MET";
  return { unusedMinutes, unusedDays, payoutRequired };
}
