import {
  socialInsuranceEstimateInput,
  type SocialInsuranceEstimate,
  type SocialInsuranceEstimateInput,
} from "../contracts/social-insurance";

export const socialInsuranceSupportedMonths = {
  from: "2025-01",
  through: "2026-12",
} as const;

export function supportsSocialInsuranceEstimate(month: string) {
  return (
    /^\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
    month >= socialInsuranceSupportedMonths.from &&
    month <= socialInsuranceSupportedMonths.through
  );
}

function floorPremium(amount: bigint, numerator: bigint, denominator: bigint) {
  return ((amount * numerator) / (denominator * 10n)) * 10n;
}

function clamp(amount: bigint, minimum: bigint, maximum: bigint) {
  return amount < minimum ? minimum : amount > maximum ? maximum : amount;
}

export function calculateSocialInsuranceEstimate(
  input: SocialInsuranceEstimateInput,
): SocialInsuranceEstimate {
  const {
    month,
    pensionMonthlyIncome,
    healthMonthlyRemuneration,
    employmentMonthlyRemuneration,
  } = socialInsuranceEstimateInput.parse(input);
  if (!supportsSocialInsuranceEstimate(month))
    throw new RangeError(
      "사회보험 예상액은 2025년과 2026년 보험료 귀속월만 지원합니다.",
    );

  const is2026 = month >= "2026-01";
  const yearStart = is2026 ? "2026-01" : "2025-01";
  const pensionLimits =
    month >= "2026-07"
      ? { from: "2026-07", minimum: 410000n, maximum: 6590000n }
      : month >= "2025-07"
        ? { from: "2025-07", minimum: 400000n, maximum: 6370000n }
        : { from: "2024-07", minimum: 390000n, maximum: 6170000n };
  const pensionStandardMonthlyIncome =
    pensionMonthlyIncome === null
      ? null
      : clamp(
          (BigInt(pensionMonthlyIncome) / 1000n) * 1000n,
          pensionLimits.minimum,
          pensionLimits.maximum,
        );
  const nationalPension =
    pensionStandardMonthlyIncome === null
      ? 0n
      : floorPremium(
          pensionStandardMonthlyIncome,
          is2026 ? 475n : 450n,
          10000n,
        );

  const health = is2026
    ? { rate: 719n, minimumTotal: 20160n, maximumTotal: 9183480n }
    : { rate: 709n, minimumTotal: 19780n, maximumTotal: 9008340n };
  const healthInsurance =
    healthMonthlyRemuneration === null
      ? 0n
      : clamp(
          floorPremium(BigInt(healthMonthlyRemuneration), health.rate, 20000n),
          health.minimumTotal / 2n,
          health.maximumTotal / 2n,
        );

  const roundCareRatio = month >= "2026-11";
  const careRate = roundCareRatio
    ? { numerator: 1314n, denominator: 10000n, from: "2026-11" }
    : {
        numerator: is2026 ? 9448n : 9182n,
        denominator: health.rate * 100n,
        from: yearStart,
      };
  const longTermCare = floorPremium(
    healthInsurance,
    careRate.numerator,
    careRate.denominator,
  );

  const employmentInsurance =
    employmentMonthlyRemuneration === null
      ? 0n
      : floorPremium(BigInt(employmentMonthlyRemuneration), 9n, 1000n);
  return {
    month,
    nationalPension: nationalPension.toString(),
    healthInsurance: healthInsurance.toString(),
    longTermCare: longTermCare.toString(),
    employmentInsurance: employmentInsurance.toString(),
    total: (
      nationalPension +
      healthInsurance +
      longTermCare +
      employmentInsurance
    ).toString(),
    basis: {
      pensionStandardMonthlyIncome:
        pensionStandardMonthlyIncome?.toString() ?? null,
      healthMonthlyRemuneration,
      employmentMonthlyRemuneration,
    },
    rates: {
      nationalPension: {
        employeePercent: is2026 ? "4.75" : "4.5",
        rateFrom: yearStart,
        limitsFrom: pensionLimits.from,
        minimumMonthlyIncome: pensionLimits.minimum.toString(),
        maximumMonthlyIncome: pensionLimits.maximum.toString(),
      },
      healthInsurance: {
        employeePercent: is2026 ? "3.595" : "3.545",
        effectiveFrom: yearStart,
        minimumTotalPremium: health.minimumTotal.toString(),
        maximumTotalPremium: health.maximumTotal.toString(),
      },
      longTermCare: {
        incomePercent: is2026 ? "0.9448" : "0.9182",
        effectiveFrom: careRate.from,
        ratioNumerator: careRate.numerator.toString(),
        ratioDenominator: careRate.denominator.toString(),
      },
      employmentInsurance: { employeePercent: "0.9", effectiveFrom: "2025-01" },
    },
  };
}
