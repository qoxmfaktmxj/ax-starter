// scripts/rule-vectors.mjs에서 사용하는 급여 계산 벡터.
import {
  localIncomeTax,
  nonTaxableAmount,
  payrollJournalLines,
} from "../packages/core/payroll-tax.ts";
import {
  calculateSocialInsuranceEstimate,
  supportsSocialInsuranceEstimate,
} from "../packages/core/social-insurance.ts";

function outcome(calculate) {
  try {
    return { output: calculate() };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { error: error.message };
  }
}

export function payrollTax() {
  const earning = (amount, accountCode, nonTaxable) => ({
    kind: "earning",
    amount,
    accountCode,
    nonTaxable,
  });
  const deduction = (amount, accountCode) => ({
    kind: "statutoryDeduction",
    amount,
    accountCode,
  });
  const meal = (amount) => earning(amount, undefined, "MEAL");
  const meals = [
    earning("3000000"),
    meal("150000"),
    meal("100000"),
    deduction("50000"),
  ];
  const journals = [
    [[earning("3375000"), deduction("50000")], "3325000"],
    [
      [
        earning("3000000", "5100"),
        earning("200000", "5120"),
        earning("100000", "5100"),
        deduction("3510", "2300"),
        deduction("350", "2310"),
        deduction("-1000", "2300"),
        { kind: "companyDeduction", amount: "10000", accountCode: "1130" },
      ],
      "3287140",
    ],
    [[earning("1000"), deduction("-300")], "1300"],
    [[earning("1000"), deduction("300"), deduction("-300")], "1000"],
    [[earning("0")], "0"],
    [[earning("-900"), deduction("100")], "-1000"],
    [[earning("1000")], "999"],
    [[earning("1000", "5100"), deduction("100", "5100")], "900"],
    [[earning("1000", "2200")], "1000"],
    [[earning("1000.01")], "1000"],
    [[earning("1000")], "1000.00"],
    [[earning("999999999999999")], "999999999999999"],
    [[earning("1000000000000000")], "1000000000000000"],
  ];
  return {
    local: [
      "0",
      "99",
      "100",
      "1000",
      "1040",
      "3510",
      "20180",
      "1507400",
      "32992000",
      "999999999999999",
      "1000000000000000",
      "-10",
      "-0",
      "10.5",
      "01",
      "",
    ].map((input) => ({ input, ...outcome(() => localIncomeTax(input)) })),
    meals: [
      [meals, true],
      [meals.slice(0, 2), true],
      [meals, false],
      [[meal("200000")], true],
      [[meal("-100")], true],
      [[meal("150000"), meal("-1000")], true],
      [[{ ...deduction("100"), nonTaxable: "MEAL" }], true],
      [[], true],
    ].map(([lines, exempt]) => ({
      lines,
      exempt,
      output: nonTaxableAmount(lines, exempt),
    })),
    journals: journals.map(([lines, net]) => ({
      lines,
      net,
      ...outcome(() => payrollJournalLines(lines, net)),
    })),
  };
}

export function socialInsurance() {
  const estimates = [];
  function estimate(month, pension, health, employment) {
    const input = {
      month,
      pensionMonthlyIncome: pension,
      healthMonthlyRemuneration: health,
      employmentMonthlyRemuneration: employment,
    };
    estimates.push({ input, output: calculateSocialInsuranceEstimate(input) });
  }
  for (const month of [
    "2025-01",
    "2025-06",
    "2025-07",
    "2025-12",
    "2026-01",
    "2026-06",
    "2026-07",
    "2026-10",
    "2026-11",
    "2026-12",
  ]) {
    estimate(month, "2000000", "2000000", "2000000");
    estimate(month, "170123", "100000", null);
    estimate(month, "1000000000", "1000000000", null);
    estimate(month, null, "5000000", null);
    estimate(month, "3001999", "2655432", "1235100");
  }
  estimate("2026-12", null, null, null);
  estimate("2026-12", "0", "0", "0");
  estimate(
    "2026-01",
    "9999999999999999",
    "9999999999999999",
    "9999999999999999",
  );
  return {
    estimates,
    supported: [
      "2024-12",
      "2025-01",
      "2025-13",
      "2026-2",
      "2026-12",
      "2027-01",
    ].map((month) => ({
      month,
      output: supportsSocialInsuranceEstimate(month),
    })),
  };
}
