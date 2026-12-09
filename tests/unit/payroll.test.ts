import { describe, expect, it } from "vitest";
import { calculateAmounts } from "../../packages/server/payroll/calculation";

const catalog = [
  { code: "ADD", name: "수당", kind: "earning" },
  { code: "COMPANY", name: "회사 공제", kind: "companyDeduction" },
  { code: "TAX", name: "근로소득세", kind: "statutoryDeduction" },
] as const;
const entry = (code: string, amount: string) => ({
  code,
  amount,
  reason: "검증 자료",
});

describe("급여 합계", () => {
  it("등록한 기본급과 별도 입력한 지급/공제를 원 단위로 합산한다", () => {
    expect(
      calculateAmounts(
        "3200000.00",
        [
          entry("ADD", "150000"),
          entry("COMPANY", "12000"),
          entry("TAX", "180000"),
        ],
        [...catalog],
      ),
    ).toMatchObject({
      gross: "3350000",
      deductions: "192000",
      net: "3158000",
      amounts: [
        { code: "BASE", amount: "3200000" },
        { code: "ADD" },
        { code: "COMPANY" },
        { code: "TAX" },
      ],
    });
  });

  it("중복 항목, 미등록 항목, 공제 초과, 소수 원 기본급을 거절한다", () => {
    const calculate = (salary: string, inputs: ReturnType<typeof entry>[]) =>
      calculateAmounts(salary, inputs, [...catalog]);
    expect(() =>
      calculate("100", [entry("TAX", "1"), entry("TAX", "1")]),
    ).toThrow();
    expect(() => calculate("100", [entry("UNREGISTERED", "1")])).toThrow();
    expect(() => calculate("100", [entry("TAX", "101")])).toThrow();
    expect(() => calculate("100.01", [])).toThrow();
  });

  it("승인 복리후생 지급과 공제를 계산에 한 번씩 반영한다", () => {
    expect(
      calculateAmounts(
        "100",
        [],
        [],
        [
          {
            id: "a",
            rowVersion: 2,
            name: "지원금",
            kind: "earning",
            amount: "30",
          },
          {
            id: "b",
            rowVersion: 2,
            name: "본인 부담",
            kind: "companyDeduction",
            amount: "10",
          },
        ],
      ),
    ).toMatchObject({
      gross: "130",
      deductions: "10",
      net: "120",
      amounts: [{ code: "BASE" }, { code: "BENEFIT_a" }, { code: "BENEFIT_b" }],
    });
  });
});
