import { workDate } from "../contracts/day-work";
import {
  severanceEvidence,
  type SeveranceInput,
  type SeveranceIssue,
  type SeveranceResult,
  type SeveranceWindow,
} from "../contracts/severance";
import { monthEnd, shiftDay } from "./day-work";

export const severanceRuleVersion = "KR-STATUTORY-SEVERANCE-2026-12-v2";
const msPerDay = 86_400_000;
const issue = (code: string, message: string): SeveranceIssue => ({
  code,
  message,
});
const dayDistance = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / msPerDay;

export function deriveSeveranceWindow(
  lastEmploymentDate: string,
): SeveranceWindow | null {
  if (!workDate.safeParse(lastEmploymentDate).success) return null;
  const eventDate = shiftDay(lastEmploymentDate, 1);
  if (!workDate.safeParse(eventDate).success) return null;
  const month = new Date(eventDate.slice(0, 7) + "-01T00:00:00Z");
  month.setUTCMonth(month.getUTCMonth() - 3);
  const firstOfMonth = month.toISOString().slice(0, 10);
  const day = eventDate.slice(8, 10);
  if (day > monthEnd(firstOfMonth).slice(8, 10)) return null;
  const periodStart = firstOfMonth.slice(0, 8) + day;
  if (!workDate.safeParse(periodStart).success) return null;
  return {
    eventDate,
    periodStart,
    periodEnd: lastEmploymentDate,
    baseDays: dayDistance(periodStart, eventDate),
  };
}

function firstAnniversary(hireDate: string) {
  const year = String(Number(hireDate.slice(0, 4)) + 1);
  const endOfMonth = monthEnd(year + hireDate.slice(4, 7) + "-01");
  return hireDate.slice(8) <= endOfMonth.slice(8)
    ? year + hireDate.slice(4)
    : shiftDay(endOfMonth, 1);
}

function fixedTwo(numerator: bigint, denominator: bigint) {
  const cents = (numerator * 200n + denominator) / (2n * denominator);
  return (
    (cents / 100n).toString() + "." + (cents % 100n).toString().padStart(2, "0")
  );
}

function centsOf(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

export function calculateSeverance(input: SeveranceInput): SeveranceResult {
  const { hireDate, lastEmploymentDate } = input;
  const eventDate = workDate.safeParse(lastEmploymentDate).success
    ? shiftDay(lastEmploymentDate, 1)
    : null;
  const window = deriveSeveranceWindow(lastEmploymentDate);
  const hasDates =
    eventDate &&
    workDate.safeParse(hireDate).success &&
    workDate.safeParse(eventDate).success &&
    hireDate < eventDate;
  const totalServiceDays = hasDates ? dayDistance(hireDate, eventDate) : null;
  let base: SeveranceResult = {
    status: "REVIEW_REQUIRED",
    serviceDays: null,
    totalServiceDays,
    serviceExcludedDays: null,
    eventDate,
    periodStart: window?.periodStart ?? null,
    periodEnd: window?.periodEnd ?? null,
    baseDays: window?.baseDays ?? null,
    excludedDays: null,
    averageDays: null,
    ordinaryPeriodWages: null,
    excludedWages: null,
    bonusIncluded: null,
    annualLeaveAllowanceIncluded: null,
    averageDailyWage: null,
    ordinaryDailyWage: null,
    basis: null,
    grossWon: null,
    issues: [],
    ruleVersion: severanceRuleVersion,
  };
  if (!hasDates || totalServiceDays === null)
    return {
      ...base,
      issues: [
        issue(
          "EMPLOYMENT_DATES",
          "입사일과 근로관계 마지막 날짜를 확인하세요.",
        ),
      ],
    };

  const parsed = severanceEvidence.safeParse(input.evidence);
  if (!parsed.success)
    return {
      ...base,
      issues: [
        issue(
          "INVALID_EVIDENCE",
          "퇴직금의 입력 금액과 증빙 형식을 확인하세요.",
        ),
      ],
    };
  const evidence = parsed.data;
  const issues: SeveranceIssue[] = [];
  if (evidence.plan !== "STATUTORY")
    issues.push(
      issue("PLAN_REVIEW", "확인된 일반 퇴직금제도만 계산할 수 있습니다."),
    );
  if (!evidence.continuityConfirmed || !evidence.serviceEvidenceRef)
    issues.push(
      issue(
        "SERVICE_EVIDENCE",
        "계속근로, 사유일, 중간정산 이력의 확인 근거를 입력하세요.",
      ),
    );
  if (!evidence.stableWorkingHours || evidence.scheduledMinutes4Weeks === null)
    issues.push(
      issue(
        "WORK_HOURS_EVIDENCE",
        "산입할 근속기간의 약정 소정근로시간을 확인하세요.",
      ),
    );
  if (issues.length) return { ...base, issues };

  const serviceExclusions = [...(evidence.serviceExclusions ?? [])].sort(
    (a, b) => a.from.localeCompare(b.from),
  );
  let serviceExcludedDays = 0;
  let includedStart = hireDate;
  let containsCalendarYear = false;
  for (const [index, row] of serviceExclusions.entries()) {
    const days = dayDistance(row.from, row.to) + 1;
    if (
      row.from < hireDate ||
      row.to > lastEmploymentDate ||
      days <= 0 ||
      (index > 0 && serviceExclusions[index - 1].to >= row.from)
    ) {
      issues.push(
        issue(
          "SERVICE_EXCLUSION_PERIOD",
          "겹치지 않는 계속근로 제외기간을 재직기간 안에 입력하세요.",
        ),
      );
      break;
    }
    if (
      evidence.excludedPeriods.some(
        (period) =>
          period.reason !== "APPROVED_NONWORK_LEAVE" &&
          row.from <= period.to &&
          period.from <= row.to,
      )
    ) {
      issues.push(
        issue(
          "SERVICE_PROTECTED_PERIOD",
          "법정 보호기간과 겹치는 구간을 계속근로기간에서 빼지 마세요.",
        ),
      );
      break;
    }
    if (
      row.reason === "BELOW_15_HOURS" &&
      (days !== 28 || dayDistance(row.from, eventDate) % 28 !== 0)
    ) {
      issues.push(
        issue(
          "SERVICE_EXCLUSION_HOURS_WINDOW",
          "초단시간 제외기간은 산정 사유일을 기준으로 역산한 4주 전체여야 합니다.",
        ),
      );
      break;
    }
    containsCalendarYear ||= firstAnniversary(includedStart) <= row.from;
    includedStart = shiftDay(row.to, 1);
    serviceExcludedDays += days;
  }
  if (issues.length) return { ...base, issues };
  containsCalendarYear ||= firstAnniversary(includedStart) <= eventDate;
  const serviceDays = totalServiceDays - serviceExcludedDays;
  base = { ...base, serviceDays, serviceExcludedDays };

  if (eventDate < firstAnniversary(hireDate) || serviceDays < 365)
    return {
      ...base,
      status: "INELIGIBLE",
      grossWon: "0",
      issues: [
        issue(
          "SERVICE_UNDER_YEAR",
          "확인된 산입 계속근로기간이 달력 기준 1년 미만입니다.",
        ),
      ],
    };
  if (serviceExcludedDays && serviceDays === 365 && !containsCalendarYear)
    return {
      ...base,
      issues: [
        issue(
          "SERVICE_YEAR_BOUNDARY",
          "제외기간 산입 후 365일인 분리 구간의 1년 자격을 확인하세요.",
        ),
      ],
    };
  if (evidence.scheduledMinutes4Weeks! < 3600)
    return {
      ...base,
      status: "INELIGIBLE",
      grossWon: "0",
      issues: [
        issue(
          "HOURS_UNDER_THRESHOLD",
          "확인된 4주 평균 주 소정근로시간이 15시간 미만입니다.",
        ),
      ],
    };
  if (!window)
    return {
      ...base,
      issues: [
        issue(
          "CALENDAR_BOUNDARY",
          "직전 3개월에 같은 일자가 없는 월말 경계의 산정기간을 확인하세요.",
        ),
      ],
    };

  const rows = [...evidence.wagePeriods].sort((a, b) =>
    a.from.localeCompare(b.from),
  );
  let cursor = window.periodStart;
  const allPeriodsMatch = rows.every((row) => {
    if (row.from !== cursor || row.to < row.from || row.to > window.periodEnd)
      return false;
    cursor = shiftDay(row.to, 1);
    return true;
  });
  if (!allPeriodsMatch || cursor !== eventDate) {
    issues.push(
      issue(
        "WAGE_PERIOD_COVERAGE",
        "직전 3개월의 정확한 임금 귀속 구간을 날짜 누락과 중복 없이 입력하세요.",
      ),
    );
  }

  let excludedDays = 0;
  const excludedForRow = new Map<string, bigint>();
  const exclusions = [...evidence.excludedPeriods].sort((a, b) =>
    a.from.localeCompare(b.from),
  );
  for (const [index, row] of exclusions.entries()) {
    const parent = rows.find(
      (wage) => wage.from <= row.from && row.to <= wage.to,
    );
    if (
      !parent ||
      row.from < window.periodStart ||
      row.to > window.periodEnd ||
      row.from > row.to ||
      (index > 0 && exclusions[index - 1].to >= row.from)
    ) {
      issues.push(
        issue(
          "EXCLUSION_PERIOD",
          "겹치지 않는 제외기간을 각 임금 귀속 구간 안에서 나누어 입력하세요.",
        ),
      );
      break;
    }
    const total = (excludedForRow.get(parent.from) ?? 0n) + BigInt(row.amount);
    if (
      total > BigInt(parent.amount) ||
      (row.reason === "UNPAID_PUBLIC_DUTY" && BigInt(row.amount) !== 0n)
    ) {
      issues.push(
        issue(
          "EXCLUSION_WAGES",
          "해당 구간의 제외 임금과 무급 의무이행 증빙을 다시 확인하세요.",
        ),
      );
      break;
    }
    excludedForRow.set(parent.from, total);
    excludedDays += dayDistance(row.from, row.to) + 1;
  }
  const averageDays = window.baseDays - excludedDays;
  if (averageDays <= 0)
    issues.push(
      issue(
        "AVERAGE_WAGE_SPECIAL",
        "산입할 일수가 없어 평균임금 특례를 별도로 확인하세요.",
      ),
    );
  if (!evidence.bonus || !evidence.annualLeaveAllowance)
    issues.push(
      issue(
        "ANNUAL_WAGE_EVIDENCE",
        "직전 12개월 상여금과 퇴직 전 확정 연차수당의 자료 또는 0원 근거를 입력하세요.",
      ),
    );
  if (
    !evidence.ordinaryDailyWage ||
    centsOf(evidence.ordinaryDailyWage.amount) === 0n
  )
    issues.push(
      issue(
        "ORDINARY_WAGE_EVIDENCE",
        "확인된 1일 통상임금과 산정 근거를 입력하세요.",
      ),
    );
  if (
    issues.length ||
    !evidence.bonus ||
    !evidence.annualLeaveAllowance ||
    !evidence.ordinaryDailyWage
  )
    return { ...base, issues };

  const beforeExclusion = rows.reduce(
    (total, row) => total + BigInt(row.amount),
    0n,
  );
  const excludedWages = [...excludedForRow.values()].reduce(
    (sum, amount) => sum + amount,
    0n,
  );
  const included = beforeExclusion - excludedWages;
  const bonus = BigInt(evidence.bonus.amount);
  const annualLeave = BigInt(evidence.annualLeaveAllowance.amount);
  const numerator = included * 4n + bonus + annualLeave;
  const denominator = BigInt(averageDays) * 4n;
  if (numerator === 0n)
    return {
      ...base,
      issues: [
        issue(
          "ZERO_WAGE_EVIDENCE",
          "산입 임금이 0원입니다. 미지급 임금과 평균임금 특례를 확인하세요.",
        ),
      ],
    };
  const ordinary = centsOf(evidence.ordinaryDailyWage.amount);
  const useOrdinary = ordinary * denominator > numerator * 100n;
  const dailyNumerator = useOrdinary ? ordinary : numerator;
  const dailyDenominator = useOrdinary ? 100n : denominator;
  const totalNumerator = dailyNumerator * 30n * BigInt(serviceDays);
  const totalDenominator = dailyDenominator * 365n;
  return {
    ...base,
    status: "CALCULATED",
    excludedDays,
    averageDays,
    ordinaryPeriodWages: beforeExclusion.toString(),
    excludedWages: excludedWages.toString(),
    bonusIncluded: fixedTwo(bonus, 4n),
    annualLeaveAllowanceIncluded: fixedTwo(annualLeave, 4n),
    averageDailyWage: fixedTwo(numerator, denominator),
    ordinaryDailyWage: fixedTwo(ordinary, 100n),
    basis: useOrdinary ? "ORDINARY" : "AVERAGE",
    grossWon: (
      (totalNumerator + totalDenominator - 1n) /
      totalDenominator
    ).toString(),
  };
}
