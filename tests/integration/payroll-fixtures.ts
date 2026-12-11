import { inArray } from "drizzle-orm";
import type { ApprovalTx } from "../../packages/server/approvals/service";
import { employees } from "../../packages/server/db/schema";
import { payrollProfiles } from "../../packages/server/payroll-profiles/tables";

export async function seedKnownSalaryProfiles(tx: ApprovalTx, ids: string[]) {
  const rows = await tx
    .select({
      employeeId: employees.id,
      orgId: employees.orgId,
      effectiveFrom: employees.hireDate,
      monthlySalary: employees.monthlySalary,
    })
    .from(employees)
    .where(inArray(employees.id, ids));
  const withSalary = rows.flatMap(({ monthlySalary, ...employee }) =>
    monthlySalary === null
      ? []
      : [
          {
            ...employee,
            monthlySalary,
            source: "BASELINE" as const,
            evidenceRef: "합성 급여 근거",
            reason: "검사에 알려진 급여 기준",
          },
        ],
  );
  if (withSalary.length) await tx.insert(payrollProfiles).values(withSalary);
}
export async function deleteKnownSalaryProfiles(tx: ApprovalTx, ids: string[]) {
  await tx
    .delete(payrollProfiles)
    .where(inArray(payrollProfiles.employeeId, ids));
}
