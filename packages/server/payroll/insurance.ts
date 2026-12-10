import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { PayrollCommand } from "../../contracts/payroll";
import type { PayrollInsuranceNotice } from "../../contracts/payroll-insurance";
import type { ApprovalTx } from "../approvals/service";
import type { PayrollActor } from "./access";
import { ApiError } from "../auth/context";
import { payrollInsuranceNotices as notices } from "./insurance-tables";
import { payrollRuns } from "./tables";

type Staff = {
  id: string;
  orgId: string;
  hireDate: string;
  retiredOn: string | null;
};
type NoticeCommand = Extract<PayrollCommand, { action: "saveInsuranceNotice" }>;
type NoticeRow = typeof notices.$inferSelect;

function view(row: NoticeRow): PayrollInsuranceNotice {
  const total = row.adjustments.reduce(
    (amount, adjustment) => amount + BigInt(adjustment.amount),
    BigInt(row.ordinaryAmount),
  );
  return {
    id: row.id,
    kind: row.kind,
    rowVersion: row.rowVersion,
    month: row.month,
    basisAmount: row.basisAmount,
    reference: row.reference,
    ordinaryAmount: row.ordinaryAmount,
    adjustments: row.adjustments,
    totalAmount: total.toString(),
  };
}

export async function currentInsuranceNotices(
  tx: ApprovalTx,
  orgId: string,
  employeeIds: string[],
  month: string,
) {
  const grouped = new Map<string, PayrollInsuranceNotice[]>();
  if (!employeeIds.length) return grouped;
  const rows = await tx
    .selectDistinctOn([notices.employeeId, notices.kind])
    .from(notices)
    .where(
      and(
        eq(notices.orgId, orgId),
        eq(notices.month, month),
        inArray(notices.employeeId, employeeIds),
      ),
    )
    .orderBy(
      asc(notices.employeeId),
      asc(notices.kind),
      desc(notices.rowVersion),
    );
  for (const row of rows) {
    const group = grouped.get(row.employeeId) ?? [];
    group.push(view(row));
    grouped.set(row.employeeId, group);
  }
  return grouped;
}

export async function saveInsuranceNotice(
  tx: ApprovalTx,
  actor: PayrollActor,
  employee: Staff,
  input: NoticeCommand,
) {
  const {
    month,
    kind,
    rowVersion,
    basisAmount,
    reference,
    ordinaryAmount,
    adjustments,
  } = input;
  if (
    month < employee.hireDate.slice(0, 7) ||
    (employee.retiredOn && month > employee.retiredOn.slice(0, 7))
  )
    throw new ApiError(
      422,
      "VALIDATION",
      "재직 기간에 해당하는 급여 귀속월을 선택하세요.",
    );
  if (adjustments.some((row) => row.sourceMonth > month))
    throw new ApiError(
      422,
      "VALIDATION",
      "정산 대상월은 급여 귀속월 이후일 수 없습니다.",
    );
  const forMonth = and(
    eq(payrollRuns.employeeId, employee.id),
    eq(payrollRuns.month, month),
  );
  const [run] = await tx
    .select({ orgId: payrollRuns.orgId, finalizedAt: payrollRuns.finalizedAt })
    .from(payrollRuns)
    .where(forMonth);
  if (run?.finalizedAt)
    throw new ApiError(
      409,
      "PAYROLL_INSURANCE_FINALIZED",
      "확정한 급여의 보험 고지는 변경할 수 없습니다.",
    );
  const [previous] = await tx
    .select()
    .from(notices)
    .where(
      and(
        eq(notices.employeeId, employee.id),
        eq(notices.month, month),
        eq(notices.kind, kind),
      ),
    )
    .orderBy(desc(notices.rowVersion))
    .limit(1);
  if (
    (run && run.orgId !== employee.orgId) ||
    (previous && previous.orgId !== employee.orgId)
  )
    throw new ApiError(
      409,
      "PAYROLL_INSURANCE_ORG",
      "이전 소속 급여의 보험 고지 여부를 확인하세요.",
    );
  if ((previous?.rowVersion ?? null) !== rowVersion)
    throw new ApiError(
      409,
      "PAYROLL_INSURANCE_STALE",
      "보험 고지가 변경되었습니다. 다시 조회하세요.",
    );
  const [saved] = await tx
    .insert(notices)
    .values({
      employeeId: employee.id,
      orgId: employee.orgId,
      kind,
      month,
      rowVersion: (previous?.rowVersion ?? 0) + 1,
      basisAmount,
      reference,
      ordinaryAmount,
      adjustments,
      confirmedBy: actor.id,
    })
    .returning({ id: notices.id });
  return saved;
}
