import {
  workRegimeReviewResolution,
  type WorkRegimeAssignment,
  type WorkRegimeEvidenceSegment,
  type WorkRegimeFact,
  type WorkRegimeIssue,
  type WorkRegimeKind,
  type WorkRegimePlanDay,
  type WorkRegimeReviewResolution,
  type WorkRegimeSettlement,
  type WorkRegimeSlice,
} from "../contracts/work-regimes";
import { monthEnd, shiftDay, weekStart } from "./day-work";
import { businessUtcOffset } from "./time-zone";

const minutesPerWeek = 40 * 60;
const msPerDay = 86_400_000;
const restMinutes = 11 * 60;
const maxPeriodDays = 185;
const minuteEpsilon = 1e-8;

function dayCount(from: string, to: string) {
  return (
    (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) /
      msPerDay +
    1
  );
}

export function workRegimeMonthEnd(from: string, months: number) {
  const anchor = Number(from.slice(8, 10));
  const target = new Date(from.slice(0, 7) + "-01T00:00:00Z");
  target.setUTCMonth(target.getUTCMonth() + months);
  const first = target.toISOString().slice(0, 10);
  const last = monthEnd(first);
  const lastDay = Number(last.slice(8, 10));
  return anchor > lastDay ? last : shiftDay(first, anchor - 2);
}

export function isSelectiveWorkRegime(kind: WorkRegimeKind) {
  return kind === "SELECTIVE_STANDARD" || kind === "SELECTIVE_RND";
}

const clockMinutes = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const reference = (days: number) =>
  Math.floor((Math.max(0, days) * minutesPerWeek) / 7);
const referenceExcess = (actualMinutes: number, days: number) =>
  Math.floor(
    Math.max(0, actualMinutes * 7 - Math.max(0, days) * minutesPerWeek) / 7,
  );

export function workRegimePlanMinutes(day: WorkRegimePlanDay) {
  return (
    clockMinutes(day.end) -
    clockMinutes(day.start) -
    (day.breakStart && day.breakEnd
      ? clockMinutes(day.breakEnd) - clockMinutes(day.breakStart)
      : 0)
  );
}

function invalidPlanDay(day: WorkRegimePlanDay) {
  const { start, end, breakStart, breakEnd } = day;
  return (
    start >= end ||
    Boolean(breakStart) !== Boolean(breakEnd) ||
    !!(
      breakStart &&
      breakEnd &&
      (breakStart <= start || breakStart >= breakEnd || breakEnd >= end)
    ) ||
    workRegimePlanMinutes(day) <= 0
  );
}

function needsRest(assignment: WorkRegimeAssignment) {
  return (
    assignment.kind === "FLEXIBLE_6_MONTH" ||
    (assignment.kind === "SELECTIVE_RND" &&
      assignment.to > workRegimeMonthEnd(assignment.from, 1))
  );
}

function requiredBreak(minutes: number) {
  return minutes >= 480 ? 60 : minutes >= 240 ? 30 : 0;
}

function dateTime(date: string, time: string) {
  return Date.parse(date + "T" + time + ":00" + businessUtcOffset);
}

const issue = (
  code: string,
  message: string,
  date?: string,
  severity: WorkRegimeIssue["severity"] = "BLOCKING",
): WorkRegimeIssue => ({ code, message, severity, ...(date ? { date } : {}) });

function mergedSegments(segments: readonly WorkRegimeEvidenceSegment[]) {
  const merged: WorkRegimeEvidenceSegment[] = [];
  for (const part of [...segments].sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && part.start <= previous.end + minuteEpsilon)
      previous.end = Math.max(previous.end, part.end);
    else merged.push({ start: part.start, end: part.end });
  }
  return merged;
}

function evidenceMinutes(segments: readonly WorkRegimeEvidenceSegment[]) {
  if (
    segments.some(
      ({ start, end }) =>
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end > 1440 ||
        start >= end,
    )
  )
    return NaN;
  return mergedSegments(segments).reduce(
    (minutes, part) => minutes + part.end - part.start,
    0,
  );
}

function coreWindowIssue(
  core: NonNullable<WorkRegimeAssignment["coreWindow"]>,
  plan: WorkRegimePlanDay,
  fact: WorkRegimeFact,
  approvedMinutes: number,
): WorkRegimeIssue | undefined {
  const { workedSegments, approvedAbsenceSegments } = fact;
  if (
    (workedSegments &&
      Math.floor(evidenceMinutes(workedSegments) + minuteEpsilon) !==
        fact.actualMinutes) ||
    (approvedAbsenceSegments &&
      !(
        Math.abs(evidenceMinutes(approvedAbsenceSegments) - approvedMinutes) <
        minuteEpsilon
      ))
  )
    return issue(
      "CORE_EVIDENCE_MISMATCH",
      "근로/승인 휴가의 구간과 확정 분수가 일치하지 않습니다.",
      fact.date,
    );
  if (
    (!workedSegments && fact.actualMinutes > 0) ||
    (!approvedAbsenceSegments && approvedMinutes > 0)
  )
    return issue(
      "CORE_EVIDENCE_MISSING",
      "의무시간대를 확인하는 데 필요한 근로 또는 승인 휴가 구간 기록이 없습니다.",
      fact.date,
    );

  const plannedBreak =
    plan.breakStart && plan.breakEnd
      ? [
          {
            start: clockMinutes(plan.breakStart),
            end: clockMinutes(plan.breakEnd),
          },
        ]
      : [];
  const from = clockMinutes(core.start);
  const to = clockMinutes(core.end);
  const coverage = mergedSegments([
    ...(workedSegments ?? []),
    ...(approvedAbsenceSegments ?? []),
    ...plannedBreak,
  ]);
  const uncoveredWindows: WorkRegimeEvidenceSegment[] = [];
  let cursor = from;
  for (const part of coverage) {
    const start = Math.max(from, part.start);
    const end = Math.min(to, part.end);
    if (end <= start) continue;
    if (start > cursor + minuteEpsilon)
      uncoveredWindows.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  if (cursor < to - minuteEpsilon)
    uncoveredWindows.push({ start: cursor, end: to });
  if (!uncoveredWindows.length) return;
  return {
    ...issue(
      "ACTUAL_WINDOW_REVIEW",
      "실근로, 승인 휴가 또는 예정 휴게로 덮이지 않은 의무시간대가 있습니다.",
      fact.date,
      "REVIEW",
    ),
    uncoveredWindows,
  };
}

export function validateWorkRegime(
  assignment: WorkRegimeAssignment,
): WorkRegimeIssue[] {
  const { kind, from, to, days } = assignment;
  const issues: WorkRegimeIssue[] = [];
  const selective = isSelectiveWorkRegime(kind);
  const daysCount = dayCount(from, to);
  const maxMonths =
    kind === "SELECTIVE_STANDARD" ? 1 : kind === "FLEXIBLE_6_MONTH" ? 6 : 3;
  const tooLong =
    kind === "FLEXIBLE_2_WEEK"
      ? daysCount > 14
      : to > workRegimeMonthEnd(from, maxMonths);
  const tooShort =
    kind === "FLEXIBLE_6_MONTH" && to <= workRegimeMonthEnd(from, 3);
  if (
    !Number.isInteger(daysCount) ||
    daysCount < 1 ||
    daysCount > maxPeriodDays ||
    tooLong ||
    tooShort
  ) {
    issues.push(
      issue(
        "PERIOD_LIMIT",
        "선택한 근무제의 정산기간 또는 단위기간을 초과하거나 충족하지 못했습니다.",
      ),
    );
  }

  if (!assignment.eligibilityConfirmed)
    issues.push(
      issue(
        "ELIGIBILITY_REQUIRED",
        "대상 근로자 범위와 적용 가능 여부를 확인하세요.",
      ),
    );
  if ((selective || kind === "FLEXIBLE_2_WEEK") && !assignment.workRulesRef)
    issues.push(issue("WORK_RULES_REQUIRED", "취업규칙 근거를 입력하세요."));
  if (
    kind !== "FLEXIBLE_2_WEEK" &&
    (!assignment.agreementRef ||
      !assignment.agreementDate ||
      assignment.agreementDate > from)
  )
    issues.push(
      issue(
        "AGREEMENT_REQUIRED",
        "배정 시작일까지 체결한 근로자대표 서면합의 근거와 날짜를 입력하세요.",
      ),
    );
  if (
    !selective &&
    (!assignment.wageProtectionRef ||
      (kind === "FLEXIBLE_6_MONTH" && !assignment.wageProtectionMethod))
  )
    issues.push(
      issue(
        "WAGE_PROTECTION_REQUIRED",
        "임금보전 근거와 필요한 이행 방식을 입력하세요.",
      ),
    );

  const { coreWindow, flexWindow, standardDayMinutes, agreedTotalMinutes } =
    assignment;
  if (selective && (!standardDayMinutes || !agreedTotalMinutes))
    issues.push(
      issue(
        "SELECTIVE_HOURS_REQUIRED",
        "선택근무 합의 총시간과 1일 표준근로시간을 입력하세요.",
      ),
    );
  if (
    selective &&
    agreedTotalMinutes &&
    agreedTotalMinutes > reference(daysCount)
  )
    issues.push(
      issue(
        "AGREED_TOTAL_LIMIT",
        "선택근무 합의 총시간의 주 평균이 40시간을 초과합니다.",
      ),
    );
  if (
    !selective &&
    (coreWindow || flexWindow || standardDayMinutes || agreedTotalMinutes)
  )
    issues.push(
      issue(
        "SELECTIVE_FIELDS_ONLY",
        "고정/선택 시간대와 표준시간/합의 총시간은 선택근무에 적용됩니다.",
      ),
    );
  if (
    (coreWindow && coreWindow.start >= coreWindow.end) ||
    (flexWindow && flexWindow.start >= flexWindow.end) ||
    (coreWindow &&
      flexWindow &&
      (coreWindow.start < flexWindow.start || coreWindow.end > flexWindow.end))
  )
    issues.push(
      issue(
        "WINDOW_RANGE",
        "고정근무 시간대와 선택근무 가능 시간대의 범위를 확인하세요.",
      ),
    );

  const uniqueDates = new Set<string>();
  const weekly = new Map<
    string,
    { first: string; minutes: number; days: WorkRegimePlanDay[] }
  >();
  let plannedTotal = 0;
  let prior: WorkRegimePlanDay | undefined;
  for (const day of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    if (day.date < from || day.date > to || uniqueDates.has(day.date)) {
      issues.push(
        issue(
          "PLAN_DATE",
          "중복되지 않는 적용 기간 내 근무일을 입력하세요.",
          day.date,
        ),
      );
      continue;
    }
    uniqueDates.add(day.date);
    if (invalidPlanDay(day)) {
      issues.push(
        issue("PLAN_TIME", "근무 및 휴게 시간 범위를 확인하세요.", day.date),
      );
      continue;
    }
    const planned = workRegimePlanMinutes(day);
    plannedTotal += planned;
    if (!selective && kind !== "FLEXIBLE_2_WEEK" && planned > 12 * 60)
      issues.push(
        issue(
          "DAILY_PLAN_LIMIT",
          "탄력근무의 일별 계획 시간이 12시간을 초과합니다.",
          day.date,
        ),
      );
    if (
      selective &&
      ((flexWindow &&
        (day.start < flexWindow.start || day.end > flexWindow.end)) ||
        (coreWindow &&
          (day.start > coreWindow.start || day.end < coreWindow.end)))
    )
      issues.push(
        issue(
          "PLAN_WINDOW",
          "선택근무 예정 시간이 합의된 시간대를 벗어납니다.",
          day.date,
        ),
      );
    if (
      clockMinutes(day.end) - clockMinutes(day.start) - planned <
      requiredBreak(planned)
    )
      issues.push(
        issue(
          "PLAN_BREAK",
          "계획 근로시간에 필요한 휴게시간을 확인하세요.",
          day.date,
        ),
      );
    if (
      prior &&
      needsRest(assignment) &&
      dateTime(day.date, day.start) - dateTime(prior.date, prior.end) <
        restMinutes * 60_000
    )
      issues.push(
        issue(
          "PLAN_REST",
          "계획된 근무일 사이에 연속 휴식 11시간이 부족합니다.",
          day.date,
        ),
      );
    prior = day;
    const week = weekStart(day.date);
    const row = weekly.get(week) ?? { first: day.date, minutes: 0, days: [] };
    row.minutes += planned;
    row.days.push(day);
    weekly.set(week, row);
  }

  if (!plannedTotal)
    issues.push(
      issue("PLAN_REQUIRED", "실제 적용할 근무일별 계획을 입력하세요."),
    );
  if (
    plannedTotal > reference(daysCount) ||
    (selective && agreedTotalMinutes && plannedTotal > agreedTotalMinutes)
  )
    issues.push(
      issue(
        "PERIOD_PLAN_LIMIT",
        "계획 총시간이 적용 기간의 주 평균 한도 또는 합의 총시간을 초과합니다.",
      ),
    );

  if (!selective) {
    const weeklyLimit = (kind === "FLEXIBLE_2_WEEK" ? 48 : 52) * 60;
    for (const [week, row] of weekly) {
      if (row.minutes > weeklyLimit)
        issues.push(
          issue(
            "WEEKLY_PLAN_LIMIT",
            "탄력근무의 주별 계획 시간이 한도를 초과합니다.",
            week,
          ),
        );
      if (kind === "FLEXIBLE_6_MONTH") {
        const deadline = shiftDay(row.first, -14);
        for (const day of row.days) {
          if (!day.notifiedOn || day.notifiedOn > deadline)
            issues.push(
              issue(
                "NOTICE_REQUIRED",
                "해당 주의 첫 근무일 2주 전까지의 일별 근무 통보 근거가 필요합니다.",
                day.date,
              ),
            );
        }
      }
    }
  }
  return issues;
}

export function calculateWorkRegimeSettlement(
  assignment: WorkRegimeAssignment,
  facts: readonly WorkRegimeFact[],
  options: {
    asOf: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    changedDuringPeriod?: boolean;
    verifiedChangeBoundary?: boolean;
  },
): WorkRegimeSettlement {
  const issues = validateWorkRegime(assignment);
  const { asOf } = options;
  const effectiveFrom =
    options.effectiveFrom && options.effectiveFrom > assignment.from
      ? options.effectiveFrom
      : assignment.from;
  const effectiveTo =
    options.effectiveTo && options.effectiveTo < assignment.to
      ? options.effectiveTo
      : assignment.to;
  const shortEmployment =
    effectiveFrom !== assignment.from || effectiveTo !== assignment.to;
  const selective = isSelectiveWorkRegime(assignment.kind);
  if (shortEmployment)
    issues.push({
      ...issue(
        "SHORT_EMPLOYMENT",
        "배정 기간과 실제 적용 기간이 달라 단축 기간의 정산 근거를 검토하세요.",
      ),
      severity: selective ? "REVIEW" : "NOTICE",
    });
  if (options.changedDuringPeriod)
    issues.push(
      issue(
        "MID_PERIOD_CHANGE",
        "기간 중 근무제 또는 소속 변경 이력을 검토하세요.",
        undefined,
        options.verifiedChangeBoundary && shortEmployment
          ? "REVIEW"
          : "BLOCKING",
      ),
    );

  const planned = new Map<string, number>();
  const plansByDate = new Map<string, WorkRegimePlanDay>();
  for (const day of assignment.days) {
    if (!invalidPlanDay(day) && !planned.has(day.date)) {
      planned.set(day.date, workRegimePlanMinutes(day));
      plansByDate.set(day.date, day);
    }
  }
  const byDate = new Map<string, WorkRegimeFact>();
  for (const fact of facts) {
    if (fact.date < effectiveFrom || fact.date > effectiveTo) {
      issues.push(
        issue(
          "FACT_OUTSIDE_PERIOD",
          "실제 적용 기간 외 실적을 확인하세요.",
          fact.date,
        ),
      );
    } else if (byDate.has(fact.date)) {
      issues.push(
        issue(
          "DUPLICATE_FACT",
          "같은 날짜의 실적이 중복되었습니다.",
          fact.date,
        ),
      );
    } else {
      byDate.set(fact.date, fact);
    }
  }
  const span = dayCount(effectiveFrom, effectiveTo);
  const validRange =
    Number.isInteger(span) && span > 0 && span <= maxPeriodDays;
  if (!validRange)
    issues.push(
      issue("EFFECTIVE_PERIOD", "실제 근무제 적용 기간을 확인하세요."),
    );

  function summarize(
    from: string,
    to: string,
  ): Omit<WorkRegimeSlice, "from" | "to"> {
    let plannedMinutes = 0;
    let actualMinutes = 0;
    let paidAbsenceMinutes = 0;
    let approvedAbsenceMinutes = 0;
    let plannedDayExcessMinutes = 0;
    let complete = validRange && asOf > to;
    if (validRange) {
      for (let date = from; date <= to; date = shiftDay(date, 1)) {
        plannedMinutes += planned.get(date) ?? 0;
        const fact = byDate.get(date);
        if (date <= asOf && fact?.status === "CONFIRMED") {
          actualMinutes += fact.actualMinutes;
          paidAbsenceMinutes += fact.paidAbsenceMinutes;
          approvedAbsenceMinutes +=
            fact.approvedAbsenceMinutes ?? fact.paidAbsenceMinutes;
          plannedDayExcessMinutes += Math.max(
            0,
            fact.actualMinutes - (planned.get(date) ?? 0),
          );
        } else {
          complete = false;
        }
      }
    }
    const days = validRange ? dayCount(from, to) : 0;
    return {
      plannedMinutes,
      actualMinutes,
      paidAbsenceMinutes,
      approvedAbsenceMinutes,
      creditedMinutes: actualMinutes + paidAbsenceMinutes,
      plannedDayExcessMinutes,
      referenceMinutes: reference(days),
      referenceExcessMinutes: referenceExcess(actualMinutes, days),
      complete,
    };
  }

  const periodMonths: WorkRegimeSettlement["periodMonths"] = [];
  const monthlyReviews: WorkRegimeSettlement["monthlyReviews"] = [];
  if (validRange) {
    for (let date = effectiveFrom; date <= effectiveTo; ) {
      const end = monthEnd(date);
      const to = end < effectiveTo ? end : effectiveTo;
      periodMonths.push({
        ...summarize(date, to),
        from: date,
        to,
        month: date.slice(0, 7),
      });
      date = shiftDay(to, 1);
    }
    if (assignment.kind === "SELECTIVE_RND" && needsRest(assignment)) {
      for (let n = 1, cursor = assignment.from; cursor <= effectiveTo; n += 1) {
        const end = workRegimeMonthEnd(assignment.from, n);
        const from = cursor > effectiveFrom ? cursor : effectiveFrom;
        const to = end < effectiveTo ? end : effectiveTo;
        if (from <= to)
          monthlyReviews.push({ ...summarize(from, to), from, to });
        cursor = shiftDay(end, 1);
      }
    }
    let previousLast: number | undefined;
    const checkRest = needsRest(assignment);
    const coreWindow = selective ? assignment.coreWindow : null;
    const flexWindow = selective ? assignment.flexWindow : null;
    const weeklyHours = new Map<string, { actual: number; plan: number }>();
    let missing: string | undefined;
    let pending: string | undefined;
    for (
      let date = effectiveFrom;
      date <= effectiveTo && date <= asOf;
      date = shiftDay(date, 1)
    ) {
      const fact = byDate.get(date);
      if (!fact || fact.status !== "CONFIRMED") {
        if (fact) pending ??= date;
        else missing ??= date;
        previousLast = undefined;
        continue;
      }
      const scheduled = planned.get(date) ?? 0;
      const approved = Math.max(
        fact.approvedAbsenceMinutes ?? 0,
        fact.paidAbsenceMinutes,
      );
      const first = fact.first ? Date.parse(fact.first) : undefined;
      const last = fact.last ? Date.parse(fact.last) : undefined;
      if (
        (first !== undefined || last !== undefined) &&
        (first === undefined ||
          last === undefined ||
          !Number.isFinite(first) ||
          !Number.isFinite(last) ||
          first >= last ||
          first < dateTime(date, "00:00") ||
          last > dateTime(shiftDay(date, 1), "00:00") ||
          fact.actualMinutes * 60_000 > last - first)
      ) {
        issues.push(
          issue(
            "FACT_TIME_INVALID",
            "타각 날짜와 확정 실근로 시간을 대사할 수 없습니다.",
            date,
          ),
        );
        previousLast = undefined;
        continue;
      }
      if (approved > scheduled || fact.actualMinutes + approved > 1440)
        issues.push(
          issue(
            "ATTENDANCE_OVERLAP",
            "실근로와 유급 부재의 겹침 또는 인정 시간을 확인하세요.",
            date,
          ),
        );
      if (scheduled > approved && fact.actualMinutes === 0)
        issues.push(
          issue(
            "PLANNED_DAY_NO_TIME",
            "계획 근무일에 확정 근로 또는 유급 부재 시간이 없습니다.",
            date,
          ),
        );
      const plan = plansByDate.get(date);
      if (coreWindow && plan) {
        const missedCore = coreWindowIssue(coreWindow, plan, fact, approved);
        if (missedCore) issues.push(missedCore);
      }
      if (!selective) {
        const week = weekStart(date);
        const total = weeklyHours.get(week) ?? { actual: 0, plan: 0 };
        total.actual += fact.actualMinutes;
        total.plan += scheduled;
        weeklyHours.set(week, total);
      }
      if (!fact.actualMinutes || (!checkRest && !flexWindow)) continue;
      if (first === undefined || last === undefined) {
        issues.push(
          issue(
            checkRest ? "REST_EVIDENCE_MISSING" : "WINDOW_EVIDENCE_MISSING",
            "연속 휴식 또는 선택근무 시간대를 확인할 출퇴근 시간이 없습니다.",
            date,
          ),
        );
        previousLast = undefined;
        continue;
      }
      if (
        checkRest &&
        previousLast !== undefined &&
        first - previousLast < restMinutes * 60_000
      )
        issues.push(
          issue(
            "ACTUAL_REST",
            "기록상 다음 근무까지 연속 휴식 11시간이 부족합니다.",
            date,
            "REVIEW",
          ),
        );
      previousLast = last;
      if (
        flexWindow &&
        (first < dateTime(date, flexWindow.start) ||
          last > dateTime(date, flexWindow.end))
      )
        issues.push(
          issue(
            "ACTUAL_WINDOW_REVIEW",
            "기록상 선택근무 합의 시간대를 벗어나 근로 여부를 검토하세요.",
            date,
            "REVIEW",
          ),
        );
    }
    for (const [week, total] of weeklyHours) {
      if (total.actual - total.plan > 12 * 60)
        issues.push(
          issue(
            "WEEKLY_EXTENSION_REVIEW",
            "계획 대비 주별 초과 실근로가 12시간을 넘었습니다.",
            week,
            "REVIEW",
          ),
        );
    }
    if (missing)
      issues.push(
        issue("MISSING_FACT", "누락된 일별 시간 기록이 있습니다.", missing),
      );
    if (pending)
      issues.push(
        issue(
          "PENDING_FACT",
          "확정되지 않은 일별 시간 기록이 있습니다.",
          pending,
        ),
      );
  }

  const { complete, ...totals } = summarize(effectiveFrom, effectiveTo);
  if (validRange && selective && totals.actualMinutes * 7 > 52 * 60 * span)
    issues.push(
      issue(
        "PERIOD_EXTENSION_REVIEW",
        "정산기간 평균 주 52시간을 초과한 실근로의 근거를 검토하세요.",
        undefined,
        "REVIEW",
      ),
    );
  return {
    ...totals,
    kind: assignment.kind,
    status:
      asOf <= effectiveTo
        ? "PROVISIONAL"
        : complete && issues.every((item) => item.severity === "NOTICE")
          ? "READY_FOR_REVIEW"
          : "REVIEW_REQUIRED",
    effectiveFrom,
    effectiveTo,
    agreedTotalMinutes: assignment.agreedTotalMinutes ?? null,
    agreedWorkExcessMinutes:
      !shortEmployment && assignment.agreedTotalMinutes
        ? Math.max(0, totals.actualMinutes - assignment.agreedTotalMinutes)
        : null,
    shortEmployment,
    periodMonths,
    monthlyReviews,
    issues,
    reviewableIssueCodes: [
      ...new Set(
        issues
          .filter((item) => item.severity === "REVIEW")
          .map((item) => item.code),
      ),
    ],
    blockingIssueCodes: [
      ...new Set(
        issues
          .filter((item) => item.severity === "BLOCKING")
          .map((item) => item.code),
      ),
    ],
  };
}

export function canReviewWorkRegimeFacts(settlement: WorkRegimeSettlement) {
  return (
    settlement.status === "REVIEW_REQUIRED" &&
    settlement.blockingIssueCodes.length === 0 &&
    settlement.reviewableIssueCodes.length > 0
  );
}

export function canResolveWorkRegimeFacts(
  settlement: WorkRegimeSettlement,
  resolution?: WorkRegimeReviewResolution,
) {
  if (!canReviewWorkRegimeFacts(settlement)) return false;
  const parsed = workRegimeReviewResolution.safeParse(resolution);
  if (!parsed.success) return false;
  const accepted = new Set(parsed.data.acceptedIssueCodes);
  return (
    accepted.size === settlement.reviewableIssueCodes.length &&
    settlement.reviewableIssueCodes.every((code) => accepted.has(code))
  );
}
