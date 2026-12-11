import type {
  PayrollSalaryBasis,
  PayrollSalaryBasisEvidence,
  PayrollSalarySegment,
  PayrollCommand,
} from "../../contracts/payroll";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { monthEnd } from "../../core/day-work";
import { digest, type ApprovalTx } from "../approvals/service";
import { ApiError } from "../auth/context";
import { resolvePayrollSalary } from "../payroll-profiles/basis";
import { payrollProfiles } from "../payroll-profiles/tables";
import { hrAppointments } from "../hr-register/tables";
import { wholeWonSalary } from "./calculation";

const days = (from: string, to: string) =>
  1 + (Date.parse(to) - Date.parse(from)) / 86400000;
const versionIssue = "급여 기준이 변경되었습니다. 다시 조회하고 계산하세요.";
type Staff = {
  id: string;
  orgId: string;
  hireDate: string;
  retiredOn: string | null;
};
type Calculation = Extract<PayrollCommand, { action: "calculate" }>;

export function monthlySalaryBasis(
  segments: PayrollSalarySegment[],
  from: string,
  to: string,
): PayrollSalaryBasis {
  let numerator = 0n;
  for (const segment of segments) {
    const amount = wholeWonSalary(segment.monthlySalary);
    if (!amount)
      return {
        status: "blocked",
        reason: "급여 기준에서 월 기본급을 원 단위로 등록하세요.",
      };
    numerator += BigInt(amount) * BigInt(days(segment.from, segment.to));
  }
  const single =
    segments.length === 1 && segments[0].from === from && segments[0].to === to;
  // Closing a profile after this month does not change the in-month amount or range.
  const version = digest(
    segments.map((s) => [
      s.profileId,
      wholeWonSalary(s.monthlySalary),
      s.from,
      s.to,
    ]),
  );
  return {
    status: single ? "single" : "proration",
    version,
    segments,
    suggestedAmount: (numerator / BigInt(days(from, to))).toString(),
  };
}

function monthSpan(person: Staff, month: string) {
  const from = month + "-01",
    to = monthEnd(from);
  const start = from < person.hireDate ? person.hireDate : from;
  const end = person.retiredOn && person.retiredOn < to ? person.retiredOn : to;
  return { from, to, start, end };
}

export const salaryScopeIssue =
  "조회 범위 안에서 해당 월의 급여 기준을 확인할 수 없습니다.";

export async function salaryPeriodInScope(
  tx: ApprovalTx,
  person: Staff,
  month: string,
  orgScope: string,
) {
  const { start, end } = monthSpan(person, month);
  if (start > end) return false;
  const movements = await tx
    .select({
      date: hrAppointments.effectiveDate,
      before: hrAppointments.before,
      after: hrAppointments.after,
    })
    .from(hrAppointments)
    .where(
      and(
        eq(hrAppointments.employeeId, person.id),
        sql`${hrAppointments.before}->>'orgId' <> ${hrAppointments.after}->>'orgId'`,
      ),
    )
    .orderBy(
      asc(hrAppointments.effectiveDate),
      asc(hrAppointments.appliedAt),
      asc(hrAppointments.id),
    );
  const initial =
    movements.filter(({ date }) => date <= start).at(-1)?.after.orgId ??
    movements[0]?.before.orgId ??
    person.orgId;
  return (
    initial === orgScope &&
    !movements.some(
      ({ date, after }) =>
        date > start && date <= end && after.orgId !== orgScope,
    )
  );
}

export async function salaryEvidenceInScope(
  tx: ApprovalTx,
  evidence: PayrollSalaryBasisEvidence | undefined,
  orgScope: string,
) {
  if (!evidence) return true;
  const ids = [...new Set(evidence.segments.map(({ profileId }) => profileId))];
  if (!ids.length) return false;
  const rows = await tx
    .select({ id: payrollProfiles.id })
    .from(payrollProfiles)
    .where(
      and(
        eq(payrollProfiles.orgId, orgScope),
        inArray(payrollProfiles.id, ids),
      ),
    );
  return rows.length === ids.length;
}

export async function readSalaryBasis(
  tx: ApprovalTx,
  person: Staff,
  month: string,
  orgScope?: string,
): Promise<PayrollSalaryBasis> {
  const { from, to, start, end } = monthSpan(person, month);
  if (start > end)
    return {
      status: "blocked",
      reason: "재직 기간에 해당하는 급여 귀속월을 선택하세요.",
    };
  if (orgScope && !(await salaryPeriodInScope(tx, person, month, orgScope)))
    return { status: "blocked", reason: salaryScopeIssue };
  const result = await resolvePayrollSalary(
    tx,
    person.id,
    start,
    end,
    orgScope,
  );
  return "reason" in result
    ? { status: "blocked", reason: result.reason }
    : monthlySalaryBasis(result.basis.segments, from, to);
}

export function verifySalaryBasis(
  current: PayrollSalaryBasis,
  input: Calculation,
): PayrollSalaryBasisEvidence {
  if (current.status === "blocked")
    throw new ApiError(422, "PAYROLL_BASIS_REQUIRED", current.reason);
  if (input.salaryBasisVersion && input.salaryBasisVersion !== current.version)
    throw new ApiError(409, "PAYROLL_BASIS_STALE", versionIssue);
  const proration = input.salaryProration;
  if (proration && proration.version !== current.version)
    throw new ApiError(409, "PAYROLL_BASIS_STALE", versionIssue);
  if (current.status === "proration" && !proration)
    throw new ApiError(
      422,
      "PAYROLL_PRORATION_REQUIRED",
      "월중 변경 또는 재직 기간의 기본급과 산정 근거를 확인하세요.",
    );
  if (current.status === "single" && proration)
    throw new ApiError(
      422,
      "PAYROLL_PRORATION_NOT_APPLICABLE",
      "한 가지 급여 기준이 적용되는 월에는 안분 금액을 입력할 수 없습니다.",
    );
  return {
    version: current.version,
    segments: current.segments,
    baseAmount: proration?.amount ?? current.suggestedAmount,
    method: proration ? "reviewed-proration" : "single",
    ...(proration ? { reference: proration.reference } : {}),
  };
}

export function salaryBasisChanged(
  basis: PayrollSalaryBasisEvidence,
  current: PayrollSalaryBasis,
) {
  return current.status === "blocked" || current.version !== basis.version;
}
