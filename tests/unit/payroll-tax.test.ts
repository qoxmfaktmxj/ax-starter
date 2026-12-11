import { describe, expect, it } from "vitest";
import { payrollTaxProfileCommand } from "../../packages/contracts/payroll-tax-profiles";
import { payrollCommand } from "../../packages/contracts/payroll";
import {
  localIncomeTax,
  mealAllowanceMonthlyLimit,
  nonTaxableAmount,
  payrollJournalLines,
} from "../../packages/core/payroll-tax";
import { quoteWithholding } from "../../packages/server/payroll/withholding";

describe("지방소득세 특별징수", () => {
  it("공식 간이세액표 예시에 소득세의 10%를 10원 미만 절사로 더한다", () => {
    // 월 과세 3,500,000원, 공제대상가족 4명, 적격 자녀 2명, 100%, 지급일 2026-03-25.
    const quote = quoteWithholding("2026-03-25", {
      taxableMonthly: "3500000",
      familyCount: 4,
      eligibleChildren: 2,
      rate: 100,
      regularResidentMain: true,
    });
    expect(quote).toMatchObject({
      basisTax: "49340",
      childCredit: "45830",
      incomeTax: "3510",
      effectiveFrom: "2026-03-01",
    });
    expect(localIncomeTax(quote.incomeTax)).toBe("350");
  });

  it.each([
    ["0", "0"],
    ["1000", "100"],
    ["1040", "100"],
    ["20180", "2010"],
    ["1507400", "150740"],
    ["32992000", "3299200"],
  ])("소득세 %s원의 지방소득세는 %s원이다", (tax, local) => {
    expect(localIncomeTax(tax)).toBe(local);
  });

  it("음수나 원 단위가 아닌 소득세를 거절한다", () => {
    expect(() => localIncomeTax("-10")).toThrow();
    expect(() => localIncomeTax("10.5")).toThrow();
  });
});

describe("비과세 식대", () => {
  const lines = [
    { kind: "earning", amount: "3000000", nonTaxable: null },
    { kind: "earning", amount: "150000", nonTaxable: "MEAL" },
    { kind: "earning", amount: "100000", nonTaxable: "MEAL" },
    { kind: "statutoryDeduction", amount: "50000", nonTaxable: null },
  ] as const;
  it("식대 비과세 대상이면 월 20만원까지만 뺀다", () => {
    expect(mealAllowanceMonthlyLimit).toBe(200000n);
    expect(nonTaxableAmount([...lines], true)).toBe("200000");
    expect(nonTaxableAmount([...lines].slice(0, 2), true)).toBe("150000");
  });
  it("과세 프로필이 식대 비과세를 적용하지 않으면 0원이다", () => {
    expect(nonTaxableAmount([...lines], false)).toBe("0");
  });
});

describe("급여 전표 계정", () => {
  it("이전 확정본처럼 계정이 없으면 급여, 미지급급여, 예수금 기본 계정을 쓴다", () => {
    expect(
      payrollJournalLines(
        [
          { kind: "earning", amount: "3375000" },
          { kind: "statutoryDeduction", amount: "50000" },
        ],
        "3325000",
      ),
    ).toEqual([
      { code: "5100", debit: "3375000", credit: "0", role: "earning" },
      { code: "2200", debit: "0", credit: "3325000", role: "payable" },
      { code: "2300", debit: "0", credit: "50000", role: "deduction" },
    ]);
  });

  it("항목별 계정과 지방소득세 예수금을 묶고 차대 합계를 맞춘다", () => {
    const lines = payrollJournalLines(
      [
        { kind: "earning", amount: "3000000", accountCode: "5100" },
        { kind: "earning", amount: "200000", accountCode: "5120" },
        { kind: "earning", amount: "100000", accountCode: "5100" },
        { kind: "statutoryDeduction", amount: "3510", accountCode: "2300" },
        { kind: "statutoryDeduction", amount: "350", accountCode: "2310" },
        { kind: "statutoryDeduction", amount: "-1000", accountCode: "2300" },
        { kind: "companyDeduction", amount: "10000", accountCode: "1130" },
      ],
      "3287140",
    );
    expect(lines).toEqual([
      { code: "5100", debit: "3100000", credit: "0", role: "earning" },
      { code: "5120", debit: "200000", credit: "0", role: "earning" },
      { code: "2200", debit: "0", credit: "3287140", role: "payable" },
      { code: "1130", debit: "0", credit: "10000", role: "deduction" },
      { code: "2300", debit: "0", credit: "2510", role: "deduction" },
      { code: "2310", debit: "0", credit: "350", role: "deduction" },
    ]);
    const sum = (key: "debit" | "credit") =>
      lines.reduce((total, line) => total + BigInt(line[key]), 0n);
    expect(sum("debit")).toBe(sum("credit"));
  });

  it("반환액이 공제보다 크면 예수금을 차변에 둔다", () => {
    expect(
      payrollJournalLines(
        [
          { kind: "earning", amount: "1000" },
          { kind: "statutoryDeduction", amount: "-300" },
        ],
        "1300",
      ),
    ).toEqual([
      { code: "5100", debit: "1000", credit: "0", role: "earning" },
      { code: "2200", debit: "0", credit: "1300", role: "payable" },
      { code: "2300", debit: "300", credit: "0", role: "deduction" },
    ]);
  });

  it("지급/공제와 실지급액이 맞지 않으면 전표를 만들지 않는다", () => {
    expect(() =>
      payrollJournalLines([{ kind: "earning", amount: "1000" }], "999"),
    ).toThrow();
  });
});

describe("과세 프로필 명령", () => {
  const schedule = {
    action: "schedule",
    requestId: crypto.randomUUID(),
    employeeId: crypto.randomUUID(),
    effectiveFrom: "2026-03-01",
    familyCount: 4,
    eligibleChildren: 2,
    rate: 100,
    mealExempt: true,
    reason: "원천징수 신고서",
  };
  it("본인을 포함한 가족 수와 80/100/120% 비율만 받는다", () => {
    expect(payrollTaxProfileCommand.safeParse(schedule).success).toBe(true);
    for (const patch of [
      { familyCount: 0 },
      { eligibleChildren: 4 },
      { rate: 90 },
      { reason: " " },
    ])
      expect(
        payrollTaxProfileCommand.safeParse({ ...schedule, ...patch }).success,
      ).toBe(false);
  });
  it("급여 계산은 프로필 적용 시 지방소득세 항목을 요구한다", () => {
    const base = {
      action: "calculate",
      employeeNo: "E1",
      month: "2026-03",
      requestId: crypto.randomUUID(),
      payDate: "2026-03-25",
      statutoryVerification: "",
      rowVersion: null,
      amounts: [],
    };
    expect(
      payrollCommand.safeParse({
        ...base,
        withholding: { source: "profile", itemCode: "TAX" },
      }).success,
    ).toBe(false);
    expect(
      payrollCommand.safeParse({
        ...base,
        withholding: {
          source: "profile",
          itemCode: "TAX",
          localTaxItemCode: "LOCAL_TAX",
        },
      }).success,
    ).toBe(true);
  });
});
