// scripts/rule-vectors.mjs에서 호출한다. 원본 규칙 함수가 기대값을 만든다.
import {
  calculateSeverance,
  deriveSeveranceWindow,
} from "../packages/core/severance.ts";
import {
  basicIncomeTax,
  calculateSeveranceTax,
  convertedSalaryDeduction,
  excludedServiceMonths,
  inclusiveMonths,
  serviceYearDeduction,
  severancePayoutPostingAmounts,
} from "../packages/core/severance-tax.ts";

export function severance() {
  const amount = (amount) => ({ amount, evidenceRef: "금액 증빙" });
  const period = (from, to, value) => ({ from, to, ...amount(value) });
  const wage = period("2026-01-01", "2026-03-31", "9000000");
  const base = {
    plan: "STATUTORY",
    continuityConfirmed: true,
    serviceEvidenceRef: "인사 근거",
    scheduledMinutes4Weeks: 9600,
    stableWorkingHours: true,
    wagePeriods: [wage],
    excludedPeriods: [],
    bonus: amount("0"),
    annualLeaveAllowance: amount("0"),
    ordinaryDailyWage: amount("90000"),
  };
  const cases = [];
  function check(
    changes = {},
    hireDate = "2025-04-01",
    lastEmploymentDate = "2026-03-31",
  ) {
    const input = {
      hireDate,
      lastEmploymentDate,
      evidence: { ...base, ...changes },
    };
    const result = calculateSeverance(input);
    cases.push({ input, result, serialized: JSON.stringify(result) });
  }
  for (const daily of ["80000", "100000"]) {
    check(
      {
        wagePeriods: [
          period("2017-06-16", "2017-06-30", "1180000"),
          period("2017-07-01", "2017-07-31", "2360000"),
          period("2017-08-01", "2017-08-31", "2360000"),
          period("2017-09-01", "2017-09-15", "1180000"),
        ],
        bonus: amount("4000000"),
        annualLeaveAllowance: amount("300000"),
        ordinaryDailyWage: amount(daily),
      },
      "2014-10-02",
      "2017-09-15",
    );
  }
  check();
  check({}, "2020-01-01", "2026-05-30");
  check({}, "2023-03-01", "2024-02-28");
  check(
    { wagePeriods: [period("2023-12-01", "2024-02-29", "9100000")] },
    "2023-03-01",
    "2024-02-29",
  );
  check({}, "2026-04-02");
  check({}, "2024-02-29");
  for (const scheduledMinutes4Weeks of [3599, 3600, null])
    check({ scheduledMinutes4Weeks });
  check({ stableWorkingHours: false });
  check({ serviceEvidenceRef: undefined });
  check({ plan: "DC" });
  check({
    plan: "UNKNOWN",
    continuityConfirmed: false,
    stableWorkingHours: false,
  });
  const excluded = {
    ...period("2026-01-01", "2026-01-10", "600000"),
    reason: "EMPLOYER_SHUTDOWN",
  };
  check({ excludedPeriods: [excluded] });
  check({
    excludedPeriods: [excluded],
    ordinaryDailyWage: amount("105000.01"),
  });
  check({ excludedPeriods: [{ ...excluded, amount: "9000001" }] });
  check({ excludedPeriods: [{ ...excluded, reason: "UNPAID_PUBLIC_DUTY" }] });
  check({ excludedPeriods: [excluded, excluded] });
  check({ wagePeriods: [] });
  check({ wagePeriods: [wage, { ...wage, from: "2026-04-01", amount: "1" }] });
  check({ bonus: null });
  check({ ordinaryDailyWage: null });
  check({
    excludedPeriods: [{ ...wage, reason: "STATUTORY_CHILDCARE_LEAVE" }],
  });
  for (const value of ["-100", "0", "9999999999999999"])
    check({ wagePeriods: [{ ...wage, amount: value }] });
  const personal = (from, to) => ({
    from,
    to,
    evidenceRef: "휴직",
    protectedPeriodExcluded: false,
    reason: "AGREED_PERSONAL_LEAVE",
    basis: "COLLECTIVE_AGREEMENT",
  });
  check(
    {
      serviceExclusions: [personal("2024-01-10", "2024-01-14")],
      excludedPeriods: [{ ...excluded, reason: "STATUTORY_CHILDCARE_LEAVE" }],
    },
    "2022-04-01",
  );
  for (const serviceExclusions of [
    [personal("2025-03-31", "2025-04-03")],
    [personal("2026-03-30", "2026-04-01")],
    [
      personal("2025-05-01", "2025-05-04"),
      personal("2025-05-04", "2025-05-06"),
    ],
    [personal("2025-05-01", "2025-05-01")],
    [
      {
        ...personal("2025-05-01", "2025-05-03"),
        protectedPeriodExcluded: true,
      },
    ],
  ])
    check({ serviceExclusions });
  const protectedPeriod = { ...excluded, reason: "FAMILY_CARE", amount: "0" };
  check({ excludedPeriods: [protectedPeriod] });
  check({
    excludedPeriods: [protectedPeriod],
    serviceExclusions: [personal("2026-01-03", "2026-01-03")],
  });
  for (const date of ["2025-04-01", "2025-05-01"])
    check(
      {
        wagePeriods: [period("2026-01-02", "2026-04-01", "9000000")],
        serviceExclusions: [personal(date, date)],
      },
      "2025-04-01",
      "2026-04-01",
    );
  const short = {
    ...personal("2026-03-04", "2026-03-31"),
    reason: "BELOW_15_HOURS",
    basis: "RETIREMENT_BENEFIT_ACT_ARTICLE_4",
    scheduledMinutes4Weeks: 3599,
  };
  for (const block of [
    short,
    { ...short, from: "2026-03-03", to: "2026-03-30" },
    { ...short, scheduledMinutes4Weeks: 3600 },
  ]) {
    check(
      { serviceExclusions: [block], scheduledMinutes4Weeks: 3600 },
      "2025-01-01",
    );
  }
  return {
    cases,
    windows: [
      "2026-07-15",
      "2026-04-30",
      "2026-05-30",
      "2024-02-29",
      "1900-01-01",
      "9998-12-31",
      "bad",
    ].map((last) => ({ last, window: deriveSeveranceWindow(last) })),
  };
}

export function severanceTax() {
  const base = {
    retirementIncome: "7868434",
    hireDate: "2023-03-02",
    lastEmploymentDate: "2026-01-15",
    serviceExclusions: [],
    irpTransfer: "0",
  };
  const cases = [
    {},
    { irpTransfer: "7868434" },
    { irpTransfer: "3000000" },
    { irpTransfer: "7868435" },
    { retirementIncome: "0" },
    { retirementIncome: "1.5" },
    { retirementIncome: "9999999999999999", irpTransfer: "5222222222222222" },
    { hireDate: "2026-02-01" },
    { hireDate: "2020-01-01", lastEmploymentDate: "2022-12-31" },
    {
      hireDate: "2004-01-01",
      lastEmploymentDate: "2023-12-31",
      retirementIncome: "100000000",
    },
    {
      hireDate: "2004-01-01",
      lastEmploymentDate: "2023-12-31",
      retirementIncome: "50000000",
    },
    {
      hireDate: "2025-03-01",
      lastEmploymentDate: "2025-08-31",
      retirementIncome: "800000",
    },
    {
      hireDate: "2023-01-01",
      lastEmploymentDate: "2025-12-31",
      retirementIncome: "5000000",
    },
    {
      hireDate: "2023-01-01",
      lastEmploymentDate: "2026-01-31",
      serviceExclusions: [{ from: "2024-01-01", to: "2024-02-01" }],
    },
    {
      serviceExclusions: [
        { from: "2024-01-01", to: "2024-02-01" },
        { from: "2024-02-01", to: "2024-03-01" },
      ],
    },
  ].map((change) => {
    const input = { ...base, ...change };
    const result = calculateSeveranceTax(input);
    const lines =
      result.status === "CALCULATED"
        ? severancePayoutPostingAmounts(result)
        : null;
    return { input, result, lines };
  });
  const boundaries = (values, compute) =>
    values
      .flatMap((n) => [n - 1, n, n + 1])
      .map((n) => [n, compute(BigInt(n)).toString()]);
  return {
    cases,
    years: [1, 5, 6, 10, 11, 20, 21, 30].map((n) => [
      n,
      serviceYearDeduction(n).toString(),
    ]),
    deductions: boundaries(
      [8000000, 70000000, 100000000, 300000000, 400000000],
      convertedSalaryDeduction,
    ),
    rates: boundaries(
      [
        14000000, 50000000, 88000000, 150000000, 300000000, 500000000,
        1000000000, 1100000000,
      ],
      basicIncomeTax,
    ),
    months: [
      ["2023-01-01", "2025-12-31"],
      ["2023-01-01", "2026-01-01"],
      ["2023-03-02", "2026-01-15"],
      ["2024-01-31", "2024-02-28"],
      ["2025-06-10", "2025-06-10"],
      ["2024-02-29", "2025-02-27"],
      ["2024-01-01", "2024-02-01"],
    ].map(([from, to]) => [
      from,
      to,
      inclusiveMonths(from, to),
      excludedServiceMonths(from, to),
    ]),
  };
}
