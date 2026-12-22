import { describe, expect, it } from "vitest";
import vectors from "../../crates/rules/tests/fixtures/severance-tax.json";
import {
  basicIncomeTax,
  calculateSeveranceTax,
  convertedSalaryDeduction,
  excludedServiceMonths,
  inclusiveMonths,
  serviceYearDeduction,
  severancePayoutPostingAmounts,
} from "../../packages/core/severance-tax";

const base = {
  retirementIncome: "7868434",
  hireDate: "2023-03-02",
  lastEmploymentDate: "2026-01-15",
  serviceExclusions: [],
  irpTransfer: "0",
};

describe("퇴직소득세 공제표와 세율", () => {
  it("2023년 이후 근속연수공제 구간 경계를 적용한다", () => {
    expect(
      [1, 5, 6, 10, 11, 20, 21, 30].map((years) =>
        serviceYearDeduction(years).toString(),
      ),
    ).toEqual([
      "1000000",
      "5000000",
      "7000000",
      "15000000",
      "17500000",
      "40000000",
      "43000000",
      "70000000",
    ]);
  });

  it("환산급여공제 구간 경계를 적용한다", () => {
    expect(
      [
        8_000_000n,
        8_000_001n,
        70_000_000n,
        100_000_000n,
        300_000_000n,
        400_000_000n,
      ].map((value) => convertedSalaryDeduction(value).toString()),
    ).toEqual([
      "8000000",
      "8000000",
      "45200000",
      "61700000",
      "151700000",
      "186700000",
    ]);
  });

  it("기본세율 구간 경계를 적용한다", () => {
    expect(
      [
        14_000_000n,
        50_000_000n,
        88_000_000n,
        150_000_000n,
        300_000_000n,
        500_000_000n,
        1_000_000_000n,
        1_100_000_000n,
      ].map((value) => basicIncomeTax(value).toString()),
    ).toEqual([
      "840000",
      "6240000",
      "15360000",
      "37060000",
      "94060000",
      "174060000",
      "384060000",
      "429060000",
    ]);
  });
});

describe("근속월수와 근속연수", () => {
  it("1개월 미만 끝수는 1개월로, 1년 미만 끝수는 1년으로 올린다", () => {
    expect(inclusiveMonths("2023-01-01", "2025-12-31")).toBe(36);
    expect(inclusiveMonths("2023-01-01", "2026-01-01")).toBe(37);
    expect(inclusiveMonths("2023-03-02", "2026-01-15")).toBe(35);
    expect(inclusiveMonths("2024-01-31", "2024-02-28")).toBe(1);
    expect(inclusiveMonths("2025-06-10", "2025-06-10")).toBe(1);
    const tax = (lastEmploymentDate: string) =>
      calculateSeveranceTax({
        ...base,
        hireDate: "2023-01-01",
        lastEmploymentDate,
      }).serviceYears;
    expect(tax("2025-12-31")).toBe(3);
    expect(tax("2026-01-01")).toBe(4);
    expect(tax("2023-01-01")).toBe(1);
    expect(tax("2027-12-31")).toBe(5);
    expect(tax("2028-01-01")).toBe(6);
  });

  it("근로하지 않은 기간은 1개월 미만을 버리고 근속월수에서 뺀다", () => {
    expect(excludedServiceMonths("2024-03-01", "2024-03-31")).toBe(1);
    expect(excludedServiceMonths("2024-03-01", "2024-03-30")).toBe(0);
    expect(excludedServiceMonths("2024-03-15", "2024-06-14")).toBe(3);
    const result = calculateSeveranceTax({
      ...base,
      hireDate: "2023-01-01",
      lastEmploymentDate: "2026-01-31",
      serviceExclusions: [{ from: "2024-03-01", to: "2024-03-31" }],
    });
    expect(result).toMatchObject({
      serviceMonths: 37,
      excludedMonths: 1,
      serviceYears: 3,
    });
  });
});

describe("공식 계산 사례", () => {
  it("국세청 퇴직소득세 계산 사례(1억원, 20년)를 원 단위까지 재현한다", () => {
    // https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?mi=6444&cntntsId=7880
    expect(
      calculateSeveranceTax({
        retirementIncome: "100000000",
        hireDate: "2004-01-01",
        lastEmploymentDate: "2023-12-31",
        serviceExclusions: [],
        irpTransfer: "0",
      }),
    ).toMatchObject({
      status: "CALCULATED",
      serviceMonths: 240,
      serviceYears: 20,
      serviceYearDeduction: "40000000",
      convertedSalary: "36000000",
      convertedSalaryDeduction: "24800000",
      taxBase: "11200000",
      convertedTax: "672000",
      incomeTax: "1120000",
      localIncomeTax: "112000",
      withheldIncomeTax: "1120000",
      withheldLocalIncomeTax: "112000",
      cashPayout: "98768000",
    });
  });

  it("기획재정부 개정 문답의 퇴직금 5천만원, 20년 근무 세액 0원을 재현한다", () => {
    // https://www.korea.kr/briefing/pressReleaseView.do?newsId=156517644
    expect(
      calculateSeveranceTax({
        retirementIncome: "50000000",
        hireDate: "2004-01-01",
        lastEmploymentDate: "2023-12-31",
        serviceExclusions: [],
        irpTransfer: "0",
      }),
    ).toMatchObject({
      serviceYearDeduction: "40000000",
      convertedSalary: "6000000",
      convertedSalaryDeduction: "6000000",
      taxBase: "0",
      incomeTax: "0",
    });
  });
});

describe("퇴직소득세 산정", () => {
  it("1년 미만 근속도 1년으로 보고 공제가 소득을 넘으면 세액이 없다", () => {
    expect(
      calculateSeveranceTax({
        ...base,
        retirementIncome: "800000",
        hireDate: "2025-03-01",
        lastEmploymentDate: "2025-08-31",
      }),
    ).toMatchObject({
      status: "CALCULATED",
      serviceMonths: 6,
      serviceYears: 1,
      serviceYearDeduction: "800000",
      convertedSalary: "0",
      taxBase: "0",
      incomeTax: "0",
      localIncomeTax: "0",
      withheldIncomeTax: "0",
      cashPayout: "800000",
    });
  });

  it("환산급여가 공제 100% 구간이면 과세표준이 0원이다", () => {
    expect(
      calculateSeveranceTax({
        ...base,
        retirementIncome: "5000000",
        hireDate: "2023-01-01",
        lastEmploymentDate: "2025-12-31",
      }),
    ).toMatchObject({
      serviceYears: 3,
      serviceYearDeduction: "3000000",
      convertedSalary: "8000000",
      convertedSalaryDeduction: "8000000",
      taxBase: "0",
      incomeTax: "0",
    });
  });

  it("확정 퇴직금 사례의 세액과 IRP 과세이연을 나눈다", () => {
    const cash = calculateSeveranceTax(base);
    expect(cash).toMatchObject({
      status: "CALCULATED",
      serviceMonths: 35,
      serviceYears: 3,
      serviceYearDeduction: "3000000",
      convertedSalary: "19473736",
      convertedSalaryDeduction: "14884241",
      taxBase: "4589495",
      convertedTax: "275369",
      incomeTax: "68842",
      localIncomeTax: "6884",
      deferredIncomeTax: "0",
      withheldIncomeTax: "68840",
      withheldLocalIncomeTax: "6880",
      cashPayout: "7792714",
    });
    const all = calculateSeveranceTax({ ...base, irpTransfer: "7868434" });
    expect(all).toMatchObject({
      deferredIncomeTax: "68842",
      withheldIncomeTax: "0",
      withheldLocalIncomeTax: "0",
      cashPayout: "0",
    });
    const part = calculateSeveranceTax({ ...base, irpTransfer: "3000000" });
    // 68,842 x 3,000,000 / 7,868,434 = 26,247.xx, 징수액은 10원 미만을 버린다.
    expect(part).toMatchObject({
      deferredIncomeTax: "26247",
      deferredLocalIncomeTax: "2624",
      withheldIncomeTax: "42590",
      withheldLocalIncomeTax: "4250",
      cashPayout: "4821594",
    });
    const lines = severancePayoutPostingAmounts(part);
    const sum = (key: "debit" | "credit") =>
      lines.reduce((total, line) => total + BigInt(line[key]), 0n);
    expect(sum("debit")).toBe(sum("credit"));
    expect(lines.map(({ code }) => code)).toEqual([
      "5110",
      "2300",
      "2210",
      "2220",
    ]);
    expect(severancePayoutPostingAmounts(all).map(({ code }) => code)).toEqual([
      "5110",
      "2220",
    ]);
  });

  it("지원 범위 밖 입력은 검토로 남긴다", () => {
    const codes = (input: Partial<typeof base>) =>
      calculateSeveranceTax({ ...base, ...input }).issues.map(
        ({ code }) => code,
      );
    expect(
      codes({ hireDate: "2020-01-01", lastEmploymentDate: "2022-12-31" }),
    ).toEqual(["RULE_PERIOD"]);
    expect(codes({ irpTransfer: "7868435" })).toEqual(["IRP_EXCEEDS"]);
    expect(codes({ retirementIncome: "1.5" })).toEqual(["AMOUNT"]);
    expect(codes({ hireDate: "2026-02-01" })).toEqual(["SERVICE_DATES"]);
    expect(
      calculateSeveranceTax({
        ...base,
        serviceExclusions: [
          { from: "2024-01-01", to: "2024-02-01" },
          { from: "2024-02-01", to: "2024-03-01" },
        ],
      }).issues.map(({ code }) => code),
    ).toEqual(["SERVICE_EXCLUSION"]);
  });
});

describe("서버 계산과의 일치", () => {
  it.each(vectors.cases)("Rust 벡터와 같은 결과를 낸다: %#", (row) => {
    expect(calculateSeveranceTax(row.input)).toEqual(row.result);
  });
});
