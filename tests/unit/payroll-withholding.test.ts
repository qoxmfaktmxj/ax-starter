import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  withholdingQuery,
  type WithholdingInputs,
} from "../../packages/contracts/payroll-withholding";
import { quoteWithholding } from "../../packages/server/payroll/withholding";
import table from "../../packages/server/payroll/withholding-table.json";

const current = "2026-03-01";
const input = (
  salary: number,
  familyCount = 1,
  eligibleChildren = 0,
  rate: WithholdingInputs["rate"] = 100,
): WithholdingInputs => ({
  taxableMonthly: String(salary),
  familyCount,
  eligibleChildren,
  rate,
  regularResidentMain: true,
});

describe("공식 근로소득 간이세액표", () => {
  it("홈택스 두 XLSX의 공개표 647행과 전 수치를 보존한다", () => {
    expect(table).toHaveLength(647);
    expect(
      createHash("sha256").update(JSON.stringify(table), "utf8").digest("hex"),
    ).toBe("2ff0a4281373f30d544b3bd041139786d73b691bab38180a315c8e2e8888abba");
  });
  it("홈택스 예시를 지급일에 맞춰 재현한다", () => {
    expect(quoteWithholding("2026-02-28", input(3500000, 4, 2))).toMatchObject({
      basisTax: "49340",
      childCredit: "29160",
      incomeTax: "20180",
      effectiveFrom: "2024-03-01",
    });
    expect(quoteWithholding(current, input(3500000, 4, 2))).toMatchObject({
      basisTax: "49340",
      childCredit: "45830",
      incomeTax: "3510",
      effectiveFrom: current,
    });
    expect(() => quoteWithholding("2024-02-29", input(3500000, 4, 2))).toThrow(
      "2024년 3월 1일",
    );
  });
  it.each([
    [769999, 0],
    [770000, 0],
    [1059999, 0],
    [1060000, 1040],
    [9999999, 1503990],
    [10000000, 1507400],
    [10010000, 1535830],
    [87000000, 32542000],
    [88000000, 32992000],
  ])("과세 월급 %i원 경계를 확인한다", (salary, tax) => {
    expect(quoteWithholding(current, input(salary)).incomeTax).toBe(
      String(tax),
    );
  });
  it("공제 대상 11인 초과, 자녀 공제 후 음수, 80/120% 및 소액 경계를 확인한다", () => {
    expect(
      [10, 11, 12].map(
        (n) => quoteWithholding(current, input(10000000, n)).incomeTax,
      ),
    ).toEqual(["990840", "960840", "930840"]);
    expect(quoteWithholding(current, input(1780000, 3, 1))).toMatchObject({
      basisTax: "2230",
      childCredit: "20830",
      incomeTax: "0",
    });
    expect(quoteWithholding(current, input(3500000, 4, 2, 80))).toMatchObject({
      adjustedTax: "2800",
      incomeTax: "2800",
    });
    expect(quoteWithholding(current, input(3500000, 4, 2, 120))).toMatchObject({
      adjustedTax: "4210",
      incomeTax: "4210",
    });
    expect(quoteWithholding(current, input(1060000, 1, 0, 80))).toMatchObject({
      adjustedTax: "830",
      incomeTax: "0",
    });
    expect(quoteWithholding(current, input(1060000, 1, 0, 120))).toMatchObject({
      adjustedTax: "1240",
      incomeTax: "1240",
    });
  });
  it("부양가족에 본인 1명을 포함하고 지원 범위를 명시해야 한다", () => {
    expect(
      withholdingQuery.safeParse({
        payDate: current,
        inputs: input(3500000, 2, 2),
      }).success,
    ).toBe(false);
    expect(
      withholdingQuery.safeParse({
        payDate: current,
        inputs: { ...input(3500000), regularResidentMain: false },
      }).success,
    ).toBe(false);
    expect(
      withholdingQuery.safeParse({
        payDate: current,
        inputs: { ...input(3500000), taxableMonthly: "1.99" },
      }).success,
    ).toBe(false);
  });
});
