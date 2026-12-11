import { expect, it } from "vitest";
import { monthlySalaryBasis } from "../../packages/server/payroll/salary-basis";
import type { PayrollSalarySegment } from "../../packages/contracts/payroll";

const segment: PayrollSalarySegment = {
  profileId: "virtual-profile-id",
  rowVersion: 1,
  monthlySalary: "3200000.00",
  effectiveFrom: "2025-01-01",
  from: "2025-02-10",
  to: "2025-02-28",
};
it("월 실달력일 안분은 마지막에 원 미만을 한 번만 버리고 월 범위 밖 버전에는 영향받지 않는다", () => {
  const first = monthlySalaryBasis([segment], "2025-02-01", "2025-02-28");
  expect(first).toMatchObject({
    status: "proration",
    suggestedAmount: "2171428",
  });
  const later = monthlySalaryBasis(
    [{ ...segment, rowVersion: 2 }],
    "2025-02-01",
    "2025-02-28",
  );
  expect(later).toMatchObject({
    version: first.status !== "blocked" ? first.version : undefined,
  });
  expect(
    monthlySalaryBasis(
      [{ ...segment, monthlySalary: "3200000.01" }],
      "2025-02-01",
      "2025-02-28",
    ),
  ).toMatchObject({ status: "blocked" });
});
