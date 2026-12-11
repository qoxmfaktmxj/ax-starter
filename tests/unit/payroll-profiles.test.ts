import { describe, expect, it } from "vitest";
import { payrollProfileCommand } from "../../packages/contracts/payroll-profiles";
import { wholeWonSalary } from "../../packages/server/payroll/calculation";

const command = {
  action: "schedule",
  requestId: "11111111-1111-4111-8111-111111111111",
  employeeId: "22222222-2222-4222-8222-222222222222",
  effectiveFrom: "2027-01-01",
  evidenceRef: "HR-PAY-TEST",
  reason: "가상 기본급 기준",
};

describe("급여 프로필 원 단위 경계", () => {
  it.each(["1", "3000000", "3000000.0", "3000000.00", "99999999999999.00"])(
    "계산 가능한 원 단위 값 %s를 허용한다",
    (monthlySalary) => {
      const result = payrollProfileCommand.safeParse({
        ...command,
        monthlySalary,
      });
      expect(result.success).toBe(true);
      expect(wholeWonSalary(monthlySalary)).toBeDefined();
    },
  );

  it.each([
    "0",
    "0.00",
    "3000000.01",
    "3000000.5",
    "3000000.001",
    "100000000000000",
    "-3000000",
  ])("급여 계산에 사용할 수 없는 %s를 저장 전에 거부한다", (monthlySalary) => {
    const result = payrollProfileCommand.safeParse({
      ...command,
      monthlySalary,
    });
    expect(result.success).toBe(false);
    expect(wholeWonSalary(monthlySalary)).toBeUndefined();
  });
});
