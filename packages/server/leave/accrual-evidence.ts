import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import type {
  LeaveAccrualInput,
  LeaveAccrualWindow,
} from "../../contracts/leave-accrual";
import type {
  LeaveAccrualManualGrant,
  LeaveAccrualReviewCommand,
  LeaveAccrualReviewSnapshot,
} from "../../contracts/leave-accrual-workspace";
import { shiftDay } from "../../core/day-work";
import type { Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { dayWorkClosures } from "../db/schema";
import { leaveStatutoryManualMatches as matches } from "./accrual-tables";
import { leaveGrants, leavePolicies } from "./tables";
import { readBalance } from "./service";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);

export async function attendanceEvidence(
  tx: Tx,
  employeeId: string,
  window: LeaveAccrualWindow | null,
) {
  if (!window) return [];
  const closures = await tx
    .select({
      orgId: dayWorkClosures.orgId,
      month: dayWorkClosures.month,
      version: dayWorkClosures.version,
      days: dayWorkClosures.days,
    })
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, employeeId),
        gte(dayWorkClosures.month, window.periodStart.slice(0, 7)),
        lte(dayWorkClosures.month, window.periodEnd.slice(0, 7)),
      ),
    )
    .orderBy(asc(dayWorkClosures.month), asc(dayWorkClosures.orgId));
  const byDate = new Map<
    string,
    { day: (typeof closures)[number]["days"][number]; version: string }[]
  >();
  for (const row of closures) {
    for (const day of row.days) {
      const list = byDate.get(day.date) ?? [];
      list.push({ day, version: row.version });
      byDate.set(day.date, list);
    }
  }
  return window.assessmentMonths.map(({ periodStart, periodEnd }) => {
    let checkedDays = 0;
    let scheduledDays = 0;
    let attendedDays = 0;
    const versions = new Set<string>();
    for (let date = periodStart; date <= periodEnd; date = shiftDay(date, 1)) {
      checkedDays++;
      const rows = byDate.get(date) ?? [];
      for (const row of rows) versions.add(row.version);
      if (rows.length !== 1) continue;
      const { day } = rows[0];
      if (day.status === "unassigned") continue;
      checkedDays--;
      if (!day.scheduled) continue;
      scheduledDays++;
      if (day.status === "complete" && day.workedMs > 0) attendedDays++;
    }
    return {
      month: {
        periodStart,
        periodEnd,
        scheduledDays,
        attendedDays,
        deemedDays: 0,
        confirmedAbsentDays: 0,
        unconfirmedDays: scheduledDays - attendedDays,
      },
      unknownDates: checkedDays,
      closureVersions: [...versions].sort(),
    };
  });
}

export function reconcileAttendance(
  evidence: Awaited<ReturnType<typeof attendanceEvidence>>,
  manual?: LeaveAccrualReviewCommand["attendance"],
) {
  const months: LeaveAccrualInput["months"] = [];
  const sources: LeaveAccrualReviewSnapshot["attendanceSources"] = [];
  const manualByDate = new Map(
    manual?.months.map((month) => [month.periodStart, month]),
  );
  if (manualByDate.size !== (manual?.months.length ?? 0))
    throw invalid("같은 평가 월의 출근 증빙이 중복되었습니다.");
  for (const item of evidence) {
    const { month, unknownDates, closureVersions } = item;
    const supplied = manualByDate.get(month.periodStart);
    manualByDate.delete(month.periodStart);
    const needsHr =
      unknownDates > 0 ||
      month.unconfirmedDays > 0 ||
      month.scheduledDays === 0;
    if (
      supplied &&
      (supplied.periodEnd !== month.periodEnd ||
        supplied.scheduledDays < month.scheduledDays ||
        supplied.scheduledDays > month.scheduledDays + unknownDates ||
        supplied.attendedDays < month.attendedDays ||
        (!needsHr &&
          (supplied.attendedDays !== month.attendedDays ||
            supplied.deemedDays !== 0 ||
            supplied.confirmedAbsentDays !== 0 ||
            supplied.unconfirmedDays !== 0)))
    )
      throw invalid(
        "마감된 근태와 HR 출근 증빙의 기간 또는 일수가 일치하지 않습니다.",
      );
    const source =
      supplied && needsHr ? "HR" : needsHr ? "UNCONFIRMED" : "MONTH_CLOSURE";
    sources.push({
      periodStart: month.periodStart,
      periodEnd: month.periodEnd,
      source,
      closureVersions,
    });
    months.push(supplied && needsHr ? supplied : month);
  }
  if (manualByDate.size)
    throw invalid("평가 기간에 해당하는 월의 증빙을 입력하세요.");
  return { months, sources };
}

export async function manualCredits(
  tx: Tx,
  employeeId: string,
  policy: Pick<typeof leavePolicies.$inferSelect, "code" | "year">,
  window: LeaveAccrualWindow | null,
  today: string,
): Promise<LeaveAccrualManualGrant[]> {
  const matched = tx
    .select({
      grantId: matches.grantId,
      minutes: sql<number>`sum(${matches.minutes})`
        .mapWith(Number)
        .as("matched_minutes"),
      transferredMinutes: sql<number>`sum(${matches.transferredMinutes})`
        .mapWith(Number)
        .as("transferred_minutes"),
    })
    .from(matches)
    .groupBy(matches.grantId)
    .as("matched_manually");
  const rows = await tx
    .select({
      grantId: leaveGrants.id,
      sourcePolicy: leavePolicies,
      minutes: leaveGrants.minutes,
      grantedAt: leaveGrants.grantedAt,
      already: sql<number>`coalesce(${matched.minutes}, 0)`.mapWith(Number),
      transferred:
        sql<number>`coalesce(${matched.transferredMinutes}, 0)`.mapWith(Number),
    })
    .from(leaveGrants)
    .innerJoin(leavePolicies, eq(leavePolicies.id, leaveGrants.policyId))
    .leftJoin(matched, eq(matched.grantId, leaveGrants.id))
    .where(
      and(
        eq(leaveGrants.employeeId, employeeId),
        eq(leavePolicies.code, policy.code),
        gte(
          leavePolicies.year,
          window ? Number(window.periodStart.slice(0, 4)) : policy.year,
        ),
        lte(
          leavePolicies.year,
          window ? Number(window.validThrough.slice(0, 4)) : policy.year,
        ),
      ),
    )
    .orderBy(asc(leaveGrants.grantedAt), asc(leaveGrants.id));
  const matchedHistory = new Map<string, number>();
  for (const { sourcePolicy, already, transferred } of rows) {
    matchedHistory.set(
      sourcePolicy.id,
      (matchedHistory.get(sourcePolicy.id) ?? 0) + already - transferred,
    );
  }
  const balances = new Map<string, { used: number; pending: number }>();
  const output: LeaveAccrualManualGrant[] = [];
  for (const { already, grantedAt, sourcePolicy, grantId, minutes } of rows) {
    let remaining = balances.get(sourcePolicy.id);
    if (!remaining) {
      const balance = await readBalance(tx, employeeId, sourcePolicy, today);
      remaining = {
        used: Math.max(
          0,
          balance.used -
            balance.carryUsed -
            (balance.statutoryUsed ?? 0) +
            balance.carriedOut -
            (matchedHistory.get(sourcePolicy.id) ?? 0),
        ),
        pending: Math.max(
          0,
          balance.pending -
            balance.carryPending -
            (balance.statutoryPending ?? 0),
        ),
      };
      balances.set(sourcePolicy.id, remaining);
    }
    const unmatchedMinutes = minutes - already;
    // 기존 연도 잔액은 부여별 사용 배정이 없으므로 먼저 부여된 미대사분부터 사용을 대응한다.
    const historical = Math.min(unmatchedMinutes, remaining.used);
    const legacyPending = Math.min(
      unmatchedMinutes - historical,
      remaining.pending,
    );
    remaining.used -= historical;
    remaining.pending -= legacyPending;
    output.push({
      grantId,
      minutes,
      policyId: sourcePolicy.id,
      policyYear: sourcePolicy.year,
      policyCode: sourcePolicy.code,
      grantedAt: grantedAt.toISOString(),
      unmatchedMinutes,
      legacyAvailable: unmatchedMinutes - historical - legacyPending,
      legacyPending,
    });
  }
  return output;
}

export function reconcileManualCredits(
  grants: LeaveAccrualManualGrant[],
  requested: LeaveAccrualReviewCommand["manualMatches"],
): LeaveAccrualReviewSnapshot["manualTransfers"] {
  const byId = new Map(grants.map((row) => [row.grantId, row]));
  return requested.map((match) => {
    const grant = byId.get(match.grantId);
    if (!grant || match.minutes > grant.unmatchedMinutes)
      throw invalid(
        "같은 사원의 해당 기준 수동 부여와 미대사 분수를 확인하세요.",
      );
    const transferredMinutes = Math.min(grant.legacyAvailable, match.minutes);
    if (transferredMinutes < match.minutes && grant.legacyPending > 0)
      throw new ApiError(
        409,
        "LEAVE_CONFLICT",
        "미결 수동 휴가 신청을 먼저 승인, 반려 또는 철회하여 권리 대사 범위를 확정하세요.",
      );
    return { ...match, transferredMinutes };
  });
}
