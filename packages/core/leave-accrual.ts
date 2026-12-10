import type {
  LeaveAccrualInput,
  LeaveAccrualKind,
  LeaveAccrualMonth,
  LeaveAccrualReason,
  LeaveAccrualResult,
  LeaveAccrualWindow,
} from "../contracts/leave-accrual";
import { shiftDay } from "./day-work";
import { workDate } from "../contracts/day-work";

export const leaveAccrualRuleVersion = "KR-LSA60-2026-12-08-v1";
const policyStart = "2021-12-16";
const reducedHoursEffectiveStart = "2025-02-23";
const msPerDay = 86_400_000;

function anniversary(date: string, months: number) {
  const result = new Date(date + "T00:00:00Z");
  result.setUTCMonth(result.getUTCMonth() + months);
  return result.toISOString().slice(0, 10);
}

export function deriveLeaveAccrualWindow(
  hireDate: string,
  kind: LeaveAccrualKind,
  cycle: number,
): LeaveAccrualWindow | null {
  if (
    !workDate.safeParse(hireDate).success ||
    !Number.isInteger(cycle) ||
    cycle < 1 ||
    cycle > 100 ||
    (kind === "FIRST_YEAR_MONTHLY" && cycle > 11) ||
    Number(hireDate.slice(8, 10)) > 28
  )
    return null;
  const periodLength = kind === "FIRST_YEAR_MONTHLY" ? 1 : 12;
  const monthsFromHire = cycle * periodLength;
  const monthOffset = kind === "FIRST_YEAR_MONTHLY" ? 12 : monthsFromHire + 12;
  if (Number(hireDate.slice(0, 4)) + Math.ceil(monthOffset / 12) > 9998)
    return null;
  const assessmentMonths = Array.from({ length: periodLength }, (_, index) => {
    const offset = monthsFromHire - periodLength + index;
    return {
      periodStart: anniversary(hireDate, offset),
      periodEnd: shiftDay(anniversary(hireDate, offset + 1), -1),
    };
  });
  const validFrom = anniversary(hireDate, monthsFromHire);
  return {
    periodStart: assessmentMonths[0].periodStart,
    periodEnd: assessmentMonths.at(-1)!.periodEnd,
    validFrom,
    validThrough: shiftDay(
      anniversary(
        hireDate,
        kind === "FIRST_YEAR_MONTHLY" ? 12 : monthsFromHire + 12,
      ),
      -1,
    ),
    assessmentMonths,
  };
}

function reason(
  code: string,
  message: string,
  periodStart?: string,
): LeaveAccrualReason {
  return { code, message, ...(periodStart ? { periodStart } : {}) };
}

const specialReasons = {
  NONSTANDARD_CALENDAR: "회계연도 또는 사업장별 별도 발생 기준을 확인하세요.",
  CONTINUITY_UNCERTAIN:
    "재입사, 계약 갱신 또는 고용 승계 구간의 계속근로 여부를 확인하세요.",
  SUSPENDED_WORK_OBLIGATION:
    "약정 휴직, 휴업 등 근로제공 의무가 정지된 기간을 확인하세요.",
  VARIABLE_HOURS: "산정기간 중 근로시간 변경과 단시간 비교 기준을 확인하세요.",
  TRANSITION_RULE: "법령 시행일 전후에 걸친 적용 기준을 확인하세요.",
} as const;

function verifyMonth(month: LeaveAccrualMonth): LeaveAccrualReason[] {
  const {
    periodStart,
    periodEnd,
    scheduledDays,
    attendedDays,
    deemedDays,
    confirmedAbsentDays,
    unconfirmedDays,
  } = month;
  const reasons: LeaveAccrualReason[] = [];
  const span = (Date.parse(periodEnd) - Date.parse(periodStart)) / msPerDay + 1;
  const counts = [
    scheduledDays,
    attendedDays,
    deemedDays,
    confirmedAbsentDays,
    unconfirmedDays,
  ];
  if (
    !counts.every((value) => Number.isSafeInteger(value) && value >= 0) ||
    scheduledDays > span ||
    attendedDays + deemedDays + confirmedAbsentDays + unconfirmedDays !==
      scheduledDays
  )
    reasons.push(
      reason(
        "ATTENDANCE_PARTITION",
        "소정근로일과 실제 출근, 간주 출근, 확인 결근, 미확인 일수를 대사하세요.",
        periodStart,
      ),
    );
  if (unconfirmedDays > 0)
    reasons.push(
      reason(
        "ATTENDANCE_UNCONFIRMED",
        "누락 타각, 정정 대기 또는 사유 미확인 근무일을 확인하세요.",
        periodStart,
      ),
    );
  if (scheduledDays === 0)
    reasons.push(
      reason(
        "NO_SCHEDULED_DAYS",
        "소정근로일이 없는 평가 월의 사유와 적용 근거를 확인하세요.",
        periodStart,
      ),
    );

  const evidence = month.deemedEvidence ?? [];
  if (
    evidence.reduce((total, entry) => total + entry.days, 0) !== deemedDays ||
    evidence.some(
      (entry) =>
        !entry.reference.trim() ||
        (entry.startedOn && entry.startedOn > periodEnd),
    )
  )
    reasons.push(
      reason(
        "DEEMED_EVIDENCE",
        "간주 출근 일수의 법정 사유와 증빙을 대사하세요.",
        periodStart,
      ),
    );

  if (
    evidence.some(
      (entry) =>
        (entry.kind === "CHILDCARE_SHORT_WORK" ||
          entry.kind === "PREGNANCY_SHORT_WORK") &&
        (!entry.startedOn || entry.startedOn < reducedHoursEffectiveStart),
    )
  )
    reasons.push(
      reason(
        "REDUCTION_TRANSITION",
        "육아기/임신기 단축의 시작일과 시행일 적용 근거를 확인하세요.",
        periodStart,
      ),
    );
  return reasons;
}

export function calculateLeaveAccrual(
  input: LeaveAccrualInput,
): LeaveAccrualResult {
  const {
    kind,
    cycle,
    hireDate,
    asOf,
    eligibility,
    employedOnGrantDate,
    schedule,
    months,
  } = input;
  const window = deriveLeaveAccrualWindow(hireDate, kind, cycle);
  const base: LeaveAccrualResult = {
    kind,
    cycle,
    ruleVersion: leaveAccrualRuleVersion,
    periodStart: window?.periodStart ?? null,
    periodEnd: window?.periodEnd ?? null,
    validFrom: window?.validFrom ?? null,
    validThrough: window?.validThrough ?? null,
    status: "REVIEW_REQUIRED",
    days: null,
    minutes: null,
    scheduledDays: null,
    attendedDays: null,
    deemedDays: null,
    confirmedAbsentDays: null,
    unconfirmedDays: null,
    qualifyingMonths: null,
    reasons: [],
  };
  if (!window)
    return {
      ...base,
      reasons: [
        reason(
          "CALENDAR_BOUNDARY",
          "월말/윤일 입사 또는 지원하지 않는 평가 회차의 계산 기준을 확인하세요.",
        ),
      ],
    };
  if (asOf < window.validFrom)
    return {
      ...base,
      status: "FUTURE",
      reasons: [
        reason(
          "GRANT_NOT_DUE",
          "근로기간을 마친 다음 날이 아직 되지 않았습니다.",
        ),
      ],
    };
  if (window.validFrom < policyStart)
    return {
      ...base,
      reasons: [
        reason(
          "HISTORICAL_RULE_REVIEW",
          "2021-12-16 이전 발생분에는 그 당시 적용 기준을 확인하세요.",
        ),
      ],
    };

  const conditions = [...new Set(input.reviewConditions ?? [])];
  const reasons = conditions.map((condition) =>
    reason(condition, specialReasons[condition]),
  );
  if (eligibility === "UNKNOWN")
    reasons.push(
      reason(
        "APPLICABILITY_UNCONFIRMED",
        "법정 연차 적용 사업장 또는 근로자 여부를 확인하세요.",
      ),
    );
  if (employedOnGrantDate === null)
    reasons.push(
      reason(
        "EMPLOYMENT_UNCONFIRMED",
        "발생일의 근로관계 존속 여부를 확인하세요.",
      ),
    );
  if (
    schedule.kind === "UNKNOWN" ||
    (schedule.kind === "PART_TIME" &&
      (schedule.scheduledMinutes4Weeks >= schedule.referenceMinutes4Weeks ||
        schedule.referenceMinutes4Weeks > 9600))
  )
    reasons.push(
      reason(
        "SCHEDULE_UNCONFIRMED",
        "안정된 약정 소정근로시간과 비교 통상 근로자의 시간을 확인하세요.",
      ),
    );

  if (eligibility === "EXCLUDED")
    return {
      ...base,
      status: "NO_ENTITLEMENT",
      days: 0,
      minutes: 0,
      reasons: [
        reason("NOT_APPLICABLE", "확인된 법정 연차 적용 범위 밖입니다."),
      ],
    };
  if (employedOnGrantDate === false)
    return {
      ...base,
      status: "NO_ENTITLEMENT",
      days: 0,
      minutes: 0,
      reasons: [
        reason(
          "EMPLOYMENT_ENDED",
          "산정기간을 마친 다음 날 근로관계가 존속하지 않았습니다.",
        ),
      ],
    };
  if (
    !reasons.length &&
    schedule.kind === "PART_TIME" &&
    schedule.scheduledMinutes4Weeks < 4 * 15 * 60
  )
    return {
      ...base,
      status: "NO_ENTITLEMENT",
      days: 0,
      minutes: 0,
      reasons: [
        reason(
          "UNDER_15_HOURS",
          "확인된 4주 평균 주 소정근로시간이 15시간 미만입니다.",
        ),
      ],
    };

  const ordered = [...months].sort((a, b) =>
    a.periodStart.localeCompare(b.periodStart),
  );
  if (
    ordered.length !== window.assessmentMonths.length ||
    window.assessmentMonths.some(
      (expected, index) =>
        ordered[index]?.periodStart !== expected.periodStart ||
        ordered[index]?.periodEnd !== expected.periodEnd,
    )
  ) {
    reasons.push(
      reason(
        "ASSESSMENT_MONTHS",
        "입사일 기준 평가 구간의 모든 월별 출근 증빙이 필요합니다.",
      ),
    );
    return { ...base, reasons };
  }
  for (const month of ordered) reasons.push(...verifyMonth(month));

  const scheduledDays = ordered.reduce(
    (n, month) => n + month.scheduledDays,
    0,
  );
  const attendedDays = ordered.reduce((n, month) => n + month.attendedDays, 0);
  const deemedDays = ordered.reduce((n, month) => n + month.deemedDays, 0);
  const confirmedAbsentDays = ordered.reduce(
    (n, month) => n + month.confirmedAbsentDays,
    0,
  );
  const unconfirmedDays = ordered.reduce(
    (n, month) => n + month.unconfirmedDays,
    0,
  );
  const qualifyingMonths = reasons.length
    ? null
    : ordered.filter(
        (month) =>
          month.scheduledDays > 0 &&
          month.attendedDays + month.deemedDays === month.scheduledDays,
      ).length;
  const evidence = {
    scheduledDays,
    attendedDays,
    deemedDays,
    confirmedAbsentDays,
    unconfirmedDays,
    qualifyingMonths,
  };
  if (
    reasons.length ||
    schedule.kind === "UNKNOWN" ||
    qualifyingMonths === null
  )
    return { ...base, ...evidence, reasons };

  const meetsAnnualThreshold =
    (attendedDays + deemedDays) * 5 >= scheduledDays * 4;
  if (kind === "ANNUAL" && cycle === 1 && !meetsAnnualThreshold)
    return {
      ...base,
      ...evidence,
      reasons: [
        reason(
          "FIRST_YEAR_MONTHLY_RECONCILIATION",
          "첫해 출근율이 80% 미만입니다. 개근월과 첫해 월연차 기부여분을 대사하세요.",
        ),
      ],
    };

  const days =
    kind === "ANNUAL" && meetsAnnualThreshold
      ? Math.min(25, 15 + Math.floor((cycle - 1) / 2))
      : qualifyingMonths;
  const minutes =
    schedule.kind === "PART_TIME"
      ? Math.ceil(
          (days * schedule.scheduledMinutes4Weeks * 8) /
            schedule.referenceMinutes4Weeks,
        ) * 60
      : days * schedule.standardDailyMinutes;
  if (!days)
    return {
      ...base,
      ...evidence,
      status: "NO_ENTITLEMENT",
      days,
      minutes,
      reasons: [
        reason(
          "NO_QUALIFYING_MONTHS",
          "산정기간에 개근 요건을 충족한 월이 없습니다.",
        ),
      ],
    };
  if (asOf > window.validThrough)
    return {
      ...base,
      ...evidence,
      status: "EXPIRED",
      days,
      minutes,
      reasons: [
        reason(
          "STANDARD_USAGE_ENDED",
          "일반 사용기간이 지났습니다. 사용자 귀책과 미사용 수당은 난외 검토 대상입니다.",
        ),
      ],
    };
  return {
    ...base,
    ...evidence,
    status: "ELIGIBLE",
    days,
    minutes,
    reasons: [],
  };
}
