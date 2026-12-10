import { z } from "zod";

const monthlyBasis = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,15})$/,
    "보험료 산정 기준은 16자리 이하의 원 단위 정수로 입력하세요.",
  );

export const socialInsuranceMonth = z
  .string()
  .regex(
    /^\d{4}-(0[1-9]|1[0-2])$/,
    "보험료 귀속월은 YYYY-MM 형식이어야 합니다.",
  );
export const socialInsuranceEstimateInput = z.object({
  month: socialInsuranceMonth,
  pensionMonthlyIncome: monthlyBasis.nullable(),
  healthMonthlyRemuneration: monthlyBasis.nullable(),
  employmentMonthlyRemuneration: monthlyBasis.nullable(),
});
export type SocialInsuranceEstimateInput = z.infer<
  typeof socialInsuranceEstimateInput
>;

export type SocialInsuranceEstimate = {
  month: string;
  nationalPension: string;
  healthInsurance: string;
  longTermCare: string;
  employmentInsurance: string;
  total: string;
  basis: {
    pensionStandardMonthlyIncome: string | null;
    healthMonthlyRemuneration: string | null;
    employmentMonthlyRemuneration: string | null;
  };
  rates: {
    nationalPension: {
      employeePercent: string;
      rateFrom: string;
      limitsFrom: string;
      minimumMonthlyIncome: string;
      maximumMonthlyIncome: string;
    };
    healthInsurance: {
      employeePercent: string;
      effectiveFrom: string;
      minimumTotalPremium: string;
      maximumTotalPremium: string;
    };
    longTermCare: {
      incomePercent: string;
      ratioNumerator: string;
      ratioDenominator: string;
      effectiveFrom: string;
    };
    employmentInsurance: { employeePercent: string; effectiveFrom: string };
  };
};
