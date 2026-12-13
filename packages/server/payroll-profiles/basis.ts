import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import type { PayrollSalaryBasis } from "../../contracts/payroll-profiles";
import { businessDate, businessTimeZone } from "../../core/time-zone";
import { shiftDay } from "../../core/day-work";
import { serverTime, type Tx } from "../attendance/service";
import { payrollProfiles } from "./tables";
import { employees } from "../db/schema";

export function currentPayrollSalaryColumn() {
  return sql<string | null>`(
    select ${payrollProfiles.monthlySalary} from ${payrollProfiles}
    where ${payrollProfiles.employeeId} = ${employees.id} and ${payrollProfiles.status} = 'ACTIVE'
      and ${payrollProfiles.effectiveFrom} <= least((current_timestamp at time zone ${businessTimeZone})::date, ${employees.retiredOn})
    order by ${payrollProfiles.effectiveFrom} desc limit 1
  )`;
}

export async function initializePayrollSalary(
  tx: Tx,
  employee: {
    employeeId: string;
    orgId: string;
    monthlySalary?: string | null;
    hireDate: string;
    actorId: string;
  },
) {
  if (employee.monthlySalary == null) return;
  const today = businessDate(await serverTime(tx));
  await tx.insert(payrollProfiles).values({
    employeeId: employee.employeeId,
    orgId: employee.orgId,
    createdBy: employee.actorId,
    monthlySalary: employee.monthlySalary,
    effectiveFrom: employee.hireDate > today ? employee.hireDate : today,
    source: "BASELINE",
    evidenceRef: "employee.registration",
    reason: "사원 등록 시 확인한 기본급",
  });
}

export async function resolvePayrollSalary(
  tx: Tx,
  employeeId: string,
  from: string,
  to: string,
  orgScope?: string,
): Promise<{ basis: PayrollSalaryBasis } | { reason: string }> {
  const columns = {
    profileId: payrollProfiles.id,
    rowVersion: payrollProfiles.rowVersion,
    monthlySalary: payrollProfiles.monthlySalary,
    effectiveFrom: payrollProfiles.effectiveFrom,
    orgId: payrollProfiles.orgId,
  };
  const employeeActive = and(
    eq(payrollProfiles.employeeId, employeeId),
    eq(payrollProfiles.status, "ACTIVE"),
  );
  const [first] = await tx
    .select(columns)
    .from(payrollProfiles)
    .where(and(employeeActive, lte(payrollProfiles.effectiveFrom, from)))
    .orderBy(desc(payrollProfiles.effectiveFrom))
    .limit(1);
  if (from > to || !first)
    return { reason: "귀속기간 시작일에 효력이 있는 기본급 근거가 없습니다." };
  const changes = await tx
    .select(columns)
    .from(payrollProfiles)
    .where(
      and(
        employeeActive,
        gt(payrollProfiles.effectiveFrom, from),
        lte(payrollProfiles.effectiveFrom, to),
      ),
    )
    .orderBy(asc(payrollProfiles.effectiveFrom));
  const active = [first, ...changes];
  if (orgScope && active.some((row) => row.orgId !== orgScope))
    return {
      reason: "조회 범위 안에서 해당 월의 급여 기준을 확인할 수 없습니다.",
    };
  if (active.some((row) => Number(row.monthlySalary) <= 0))
    return { reason: "귀속기간에 적용할 양수 기본급을 확인하세요." };
  return {
    basis: {
      profileId: first.profileId,
      rowVersion: first.rowVersion,
      monthlySalary: first.monthlySalary,
      effectiveFrom: first.effectiveFrom,
      segments: active.map(({ orgId: _orgId, ...row }, index) => ({
        ...row,
        from: index === 0 ? from : row.effectiveFrom,
        to:
          index + 1 < active.length
            ? shiftDay(active[index + 1].effectiveFrom, -1)
            : to,
      })),
    },
  };
}
