import { describe, expect, it } from "vitest";
import {
  calculateSocialInsuranceEstimate,
  supportsSocialInsuranceEstimate,
} from "../../packages/core/social-insurance";

const regularBases = {
  pensionMonthlyIncome: "2000000",
  healthMonthlyRemuneration: "2000000",
  employmentMonthlyRemuneration: "2000000",
};

describe("regular employee social insurance estimates", () => {
  it.each([
    ["2025-01", "90000", "70900", "9180", "18000", "188080"],
    ["2025-12", "90000", "70900", "9180", "18000", "188080"],
    ["2026-01", "95000", "71900", "9440", "18000", "194340"],
    ["2026-12", "95000", "71900", "9440", "18000", "194340"],
  ])(
    "estimates 2 million won in %s",
    (
      month,
      nationalPension,
      healthInsurance,
      longTermCare,
      employmentInsurance,
      total,
    ) => {
      expect(
        calculateSocialInsuranceEstimate({ month, ...regularBases }),
      ).toMatchObject({
        nationalPension,
        healthInsurance,
        longTermCare,
        employmentInsurance,
        total,
      });
    },
  );

  it.each([
    ["2025-06", "390000", "6170000", "17550", "277650"],
    ["2025-07", "400000", "6370000", "18000", "286650"],
    ["2026-06", "400000", "6370000", "19000", "302570"],
    ["2026-07", "410000", "6590000", "19470", "313020"],
  ])(
    "selects the pension limits for %s separately from the rate year",
    (month, floor, ceiling, lowPremium, highPremium) => {
      const options = {
        month,
        healthMonthlyRemuneration: null,
        employmentMonthlyRemuneration: null,
      };
      const low = calculateSocialInsuranceEstimate({
        ...options,
        pensionMonthlyIncome: "170123",
      });
      expect(low.basis.pensionStandardMonthlyIncome).toBe(floor);
      expect(low.nationalPension).toBe(lowPremium);
      const high = calculateSocialInsuranceEstimate({
        ...options,
        pensionMonthlyIncome: "1000000000",
      });
      expect(high.basis.pensionStandardMonthlyIncome).toBe(ceiling);
      expect(high.nationalPension).toBe(highPremium);
    },
  );

  it.each([
    ["2025-12", "9890", "1280", "4504170", "583310"],
    ["2026-01", "10080", "1320", "4591740", "603370"],
    ["2026-11", "10080", "1320", "4591740", "603350"],
  ])(
    "clamps total employee and employer health premium before deriving care in %s",
    (month, lowHealth, lowCare, highHealth, highCare) => {
      const options = {
        month,
        pensionMonthlyIncome: null,
        employmentMonthlyRemuneration: null,
      };
      expect(
        calculateSocialInsuranceEstimate({
          ...options,
          healthMonthlyRemuneration: "100000",
        }),
      ).toMatchObject({
        healthInsurance: lowHealth,
        longTermCare: lowCare,
      });
      expect(
        calculateSocialInsuranceEstimate({
          ...options,
          healthMonthlyRemuneration: "1000000000",
        }),
      ).toMatchObject({
        healthInsurance: highHealth,
        longTermCare: highCare,
      });
    },
  );

  it("switches long-term-care precision at the 2026 November contribution month", () => {
    const basis = { ...regularBases, healthMonthlyRemuneration: "5000000" };
    const october = calculateSocialInsuranceEstimate({
      ...basis,
      month: "2026-10",
    });
    const november = calculateSocialInsuranceEstimate({
      ...basis,
      month: "2026-11",
    });
    expect(october.healthInsurance).toBe("179750");
    expect(november.healthInsurance).toBe(october.healthInsurance);
    expect(october.longTermCare).toBe("23620");
    expect(november.longTermCare).toBe("23610");
    expect(november.rates.longTermCare).toMatchObject({
      effectiveFrom: "2026-11",
      ratioNumerator: "1314",
      ratioDenominator: "10000",
    });
  });

  it("uses independent bases, thousands for pension, and truncates each premium to tens", () => {
    const result = calculateSocialInsuranceEstimate({
      month: "2026-12",
      pensionMonthlyIncome: "3001999",
      healthMonthlyRemuneration: "2655432",
      employmentMonthlyRemuneration: "1235100",
    });
    expect(result).toMatchObject({
      nationalPension: "142540",
      healthInsurance: "95460",
      longTermCare: "12540",
      employmentInsurance: "11110",
      basis: {
        pensionStandardMonthlyIncome: "3001000",
        healthMonthlyRemuneration: "2655432",
        employmentMonthlyRemuneration: "1235100",
      },
    });
  });

  it("leaves excluded bases empty and reports unsupported contribution months", () => {
    const options = {
      pensionMonthlyIncome: null,
      healthMonthlyRemuneration: null,
      employmentMonthlyRemuneration: null,
    };
    expect(
      calculateSocialInsuranceEstimate({ month: "2026-12", ...options }),
    ).toMatchObject({
      total: "0",
      basis: {
        pensionStandardMonthlyIncome: null,
        healthMonthlyRemuneration: null,
        employmentMonthlyRemuneration: null,
      },
    });
    expect(
      calculateSocialInsuranceEstimate({
        month: "2026-12",
        ...options,
        employmentMonthlyRemuneration: "0",
      }).employmentInsurance,
    ).toBe("0");
    for (const month of ["2024-12", "2027-01", "2025-13", "2026-2"]) {
      expect(supportsSocialInsuranceEstimate(month)).toBe(false);
      expect(() =>
        calculateSocialInsuranceEstimate({ month, ...options }),
      ).toThrow();
    }
    expect(() =>
      calculateSocialInsuranceEstimate({
        month: "2026-01",
        ...options,
        pensionMonthlyIncome: "-1",
      }),
    ).toThrow();
    expect(() =>
      calculateSocialInsuranceEstimate({
        month: "2026-01",
        ...options,
        employmentMonthlyRemuneration: "10.5",
      }),
    ).toThrow();
  });
});
