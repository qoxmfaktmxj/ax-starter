import { describe, expect, it } from "vitest";
import {
  severanceEvidence,
  type SeveranceEvidence,
  type SeveranceServiceExclusion,
} from "../../packages/contracts/severance";
import {
  calculateSeverance,
  deriveSeveranceWindow,
} from "../../packages/core/severance";

function evidence(
  overrides: Partial<SeveranceEvidence> = {},
): SeveranceEvidence {
  return {
    plan: "STATUTORY",
    continuityConfirmed: true,
    serviceEvidenceRef: "HR-SERVICE-1",
    scheduledMinutes4Weeks: 9600,
    stableWorkingHours: true,
    wagePeriods: [
      {
        from: "2026-01-01",
        to: "2026-03-31",
        amount: "9000000",
        evidenceRef: "PAY-WAGE-1",
      },
    ],
    excludedPeriods: [],
    bonus: { amount: "0", evidenceRef: "PAY-BONUS-ZERO" },
    annualLeaveAllowance: { amount: "0", evidenceRef: "PAY-LEAVE-ZERO" },
    ordinaryDailyWage: { amount: "90000", evidenceRef: "PAY-ORDINARY-1" },
    ...overrides,
  };
}

const calculate = (facts = evidence()) =>
  calculateSeverance({
    hireDate: "2025-04-01",
    lastEmploymentDate: "2026-03-31",
    evidence: facts,
  });
const codes = (facts: SeveranceEvidence) =>
  calculate(facts).issues.map((entry) => entry.code);

function personalLeave(from: string, to: string): SeveranceServiceExclusion {
  return {
    from,
    to,
    reason: "AGREED_PERSONAL_LEAVE",
    basis: "COLLECTIVE_AGREEMENT",
    evidenceRef: "HR-CBA-PERSONAL-LEAVE",
    protectedPeriodExcluded: false,
  };
}

describe("법정 최저 퇴직금", () => {
  it("고용노동부 예시의 사유일, 달력일, 상여/연차 안분 기준으로 계산한다", () => {
    const input = {
      hireDate: "2014-10-02",
      lastEmploymentDate: "2017-09-15",
      evidence: evidence({
        wagePeriods: [
          {
            from: "2017-06-16",
            to: "2017-06-30",
            amount: "1180000",
            evidenceRef: "PAY-06",
          },
          {
            from: "2017-07-01",
            to: "2017-07-31",
            amount: "2360000",
            evidenceRef: "PAY-07",
          },
          {
            from: "2017-08-01",
            to: "2017-08-31",
            amount: "2360000",
            evidenceRef: "PAY-08",
          },
          {
            from: "2017-09-01",
            to: "2017-09-15",
            amount: "1180000",
            evidenceRef: "PAY-09",
          },
        ],
        bonus: { amount: "4000000", evidenceRef: "PAY-REGULAR-BONUS" },
        annualLeaveAllowance: {
          amount: "300000",
          evidenceRef: "PAY-PRIOR-LEAVE",
        },
        ordinaryDailyWage: { amount: "80000", evidenceRef: "PAY-ORDINARY-OLD" },
      }),
    };
    expect(calculateSeverance(input)).toMatchObject({
      status: "CALCULATED",
      serviceDays: 1080,
      eventDate: "2017-09-16",
      periodStart: "2017-06-16",
      periodEnd: "2017-09-15",
      baseDays: 92,
      averageDays: 92,
      ordinaryPeriodWages: "7080000",
      bonusIncluded: "1000000.00",
      annualLeaveAllowanceIncluded: "75000.00",
      averageDailyWage: "88641.30",
      basis: "AVERAGE",
      grossWon: "7868434",
    });
    expect(
      calculateSeverance({
        ...input,
        evidence: {
          ...input.evidence,
          ordinaryDailyWage: {
            amount: "100000",
            evidenceRef: "PAY-ORDINARY-MORE",
          },
        },
      }),
    ).toMatchObject({ basis: "ORDINARY", grossWon: "8876713" });
  });

  it("근로관계 마지막 날을 포함하고 사유일을 직전 3개월에서 뺀다", () => {
    expect(deriveSeveranceWindow("2026-07-15")).toEqual({
      eventDate: "2026-07-16",
      periodStart: "2026-04-16",
      periodEnd: "2026-07-15",
      baseDays: 91,
    });
    expect(deriveSeveranceWindow("2026-04-30")?.periodStart).toBe("2026-02-01");
    expect(deriveSeveranceWindow("2026-05-30")).toBeNull();
    const result = calculateSeverance({
      hireDate: "2020-01-01",
      lastEmploymentDate: "2026-05-30",
      evidence: evidence(),
    });
    expect(result).toMatchObject({
      status: "REVIEW_REQUIRED",
      eventDate: "2026-05-31",
      grossWon: null,
    });
    expect(result.issues[0].code).toBe("CALENDAR_BOUNDARY");
  });

  it("계속근로 1년 자격을 365일 고정으로 판정하지 않는다", () => {
    const input = {
      hireDate: "2023-03-01",
      lastEmploymentDate: "2024-02-28",
      evidence: evidence(),
    };
    expect(calculateSeverance(input)).toMatchObject({
      status: "INELIGIBLE",
      serviceDays: 365,
      eventDate: "2024-02-29",
      grossWon: "0",
    });
    const qualified = calculateSeverance({
      ...input,
      lastEmploymentDate: "2024-02-29",
      evidence: evidence({
        wagePeriods: [
          {
            from: "2023-12-01",
            to: "2024-02-29",
            amount: "9100000",
            evidenceRef: "PAY-LEAP",
          },
        ],
      }),
    });
    expect(qualified).toMatchObject({ status: "CALCULATED", serviceDays: 366 });
  });

  it("정확히 주 15시간을 포함하고 미확인 또는 혼합 시간을 보류한다", () => {
    expect(calculate(evidence({ scheduledMinutes4Weeks: 3599 }))).toMatchObject(
      { status: "INELIGIBLE", grossWon: "0" },
    );
    expect(calculate(evidence({ scheduledMinutes4Weeks: 3600 }))).toMatchObject(
      { status: "CALCULATED", grossWon: "3000000" },
    );
    expect(codes(evidence({ stableWorkingHours: false }))).toContain(
      "WORK_HOURS_EVIDENCE",
    );
    expect(codes(evidence({ serviceEvidenceRef: undefined }))).toContain(
      "SERVICE_EVIDENCE",
    );
    expect(codes(evidence({ plan: "DC" }))).toContain("PLAN_REVIEW");
  });

  it("제외 임금과 달력일을 함께 빼고 통상임금의 원 미만을 적용한다", () => {
    const excluded = [
      {
        from: "2026-01-01",
        to: "2026-01-10",
        reason: "EMPLOYER_SHUTDOWN" as const,
        amount: "600000",
        evidenceRef: "HR-STOP",
      },
    ];
    const result = calculate(evidence({ excludedPeriods: excluded }));
    expect(result).toMatchObject({
      status: "CALCULATED",
      averageDailyWage: "105000.00",
      serviceDays: 365,
      ordinaryPeriodWages: "9000000",
      excludedWages: "600000",
      baseDays: 90,
      excludedDays: 10,
      averageDays: 80,
      grossWon: "3150000",
    });
    expect(
      calculate(
        evidence({
          excludedPeriods: excluded,
          ordinaryDailyWage: {
            amount: "105000.01",
            evidenceRef: "PAY-PRECISION",
          },
        }),
      ),
    ).toMatchObject({
      basis: "ORDINARY",
      ordinaryDailyWage: "105000.01",
      grossWon: "3150001",
    });
    expect(
      codes(
        evidence({ excludedPeriods: [{ ...excluded[0], amount: "9000001" }] }),
      ),
    ).toContain("EXCLUSION_WAGES");
    expect(
      codes(evidence({ excludedPeriods: [...excluded, ...excluded] })),
    ).toContain("EXCLUSION_PERIOD");
  });

  it("미확정 임금, 누락 기간, 전부 제외와 지급액 오입력을 보류한다", () => {
    const input = evidence();
    expect(codes({ ...input, wagePeriods: [] })).toContain(
      "WAGE_PERIOD_COVERAGE",
    );
    expect(
      codes({
        ...input,
        wagePeriods: [
          ...input.wagePeriods,
          {
            ...input.wagePeriods[0],
            from: "2026-04-01",
            amount: "1",
          },
        ],
      }),
    ).toContain("WAGE_PERIOD_COVERAGE");
    expect(codes({ ...input, bonus: null })).toContain("ANNUAL_WAGE_EVIDENCE");
    expect(codes({ ...input, ordinaryDailyWage: null })).toContain(
      "ORDINARY_WAGE_EVIDENCE",
    );
    expect(
      codes({
        ...input,
        excludedPeriods: [
          { ...input.wagePeriods[0], reason: "STATUTORY_CHILDCARE_LEAVE" },
        ],
      }),
    ).toContain("AVERAGE_WAGE_SPECIAL");
    expect(
      severanceEvidence.safeParse(
        evidence({
          wagePeriods: [{ ...input.wagePeriods[0], amount: "-100" }],
        }),
      ).success,
    ).toBe(false);
  });
});

describe("평균임금과 계속근로 제외의 분리", () => {
  it("재직일과 평균임금 제외기간을 서로 다른 계산에만 반영한다", () => {
    const facts = evidence({
      serviceExclusions: [personalLeave("2024-01-10", "2024-01-14")],
      excludedPeriods: [
        {
          from: "2026-01-01",
          to: "2026-01-10",
          amount: "600000",
          reason: "STATUTORY_CHILDCARE_LEAVE",
          evidenceRef: "HR-PROTECTED-LEAVE",
        },
      ],
    });
    expect(
      calculateSeverance({
        hireDate: "2022-04-01",
        lastEmploymentDate: "2026-03-31",
        evidence: facts,
      }),
    ).toMatchObject({
      status: "CALCULATED",
      ruleVersion: expect.stringContaining("v2"),
      totalServiceDays: 1461,
      serviceDays: 1456,
      serviceExcludedDays: 5,
      baseDays: 90,
      excludedDays: 10,
      averageDays: 80,
      averageDailyWage: "105000.00",
      grossWon: "12565480",
    });
  });

  it("재직 밖 또는 겹치는 구간과 법정 보호기간을 근속에서 빼지 않는다", () => {
    expect(
      codes(
        evidence({
          serviceExclusions: [personalLeave("2025-03-31", "2025-04-03")],
        }),
      ),
    ).toContain("SERVICE_EXCLUSION_PERIOD");
    expect(
      codes(
        evidence({
          serviceExclusions: [personalLeave("2026-03-30", "2026-04-01")],
        }),
      ),
    ).toContain("SERVICE_EXCLUSION_PERIOD");
    expect(
      codes(
        evidence({
          serviceExclusions: [
            personalLeave("2025-05-01", "2025-05-04"),
            personalLeave("2025-05-04", "2025-05-06"),
          ],
        }),
      ),
    ).toContain("SERVICE_EXCLUSION_PERIOD");
    const protectedPeriod = {
      from: "2026-01-01",
      to: "2026-01-10",
      amount: "0",
      reason: "FAMILY_CARE" as const,
      evidenceRef: "HR-CARE",
    };
    expect(
      calculate(evidence({ excludedPeriods: [protectedPeriod] })),
    ).toMatchObject({
      status: "CALCULATED",
      serviceDays: 365,
      serviceExcludedDays: 0,
      excludedDays: 10,
    });
    expect(
      codes(
        evidence({
          excludedPeriods: [protectedPeriod],
          serviceExclusions: [personalLeave("2026-01-03", "2026-01-03")],
        }),
      ),
    ).toContain("SERVICE_PROTECTED_PERIOD");
    expect(
      severanceEvidence.safeParse({
        ...evidence(),
        serviceExclusions: [
          {
            ...personalLeave("2025-05-01", "2025-05-03"),
            protectedPeriodExcluded: true,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("산입 365일 경계는 단일 역년이 증명되는 경우에만 확정한다", () => {
    expect(
      calculate(
        evidence({
          serviceExclusions: [personalLeave("2025-05-01", "2025-05-01")],
        }),
      ),
    ).toMatchObject({
      status: "INELIGIBLE",
      serviceDays: 364,
      grossWon: "0",
    });
    const evaluate = (date: string) =>
      calculateSeverance({
        hireDate: "2025-04-01",
        lastEmploymentDate: "2026-04-01",
        evidence: evidence({
          wagePeriods: [
            {
              from: "2026-01-02",
              to: "2026-04-01",
              amount: "9000000",
              evidenceRef: "PAY-WAGE-2",
            },
          ],
          serviceExclusions: [personalLeave(date, date)],
        }),
      });
    expect(evaluate("2025-04-01")).toMatchObject({
      status: "CALCULATED",
      serviceDays: 365,
    });
    const split = evaluate("2025-05-01");
    expect(split).toMatchObject({
      status: "REVIEW_REQUIRED",
      serviceDays: 365,
      grossWon: null,
    });
    expect(split.issues[0].code).toBe("SERVICE_YEAR_BOUNDARY");
  });

  it("4주 평균 주15시간 미만 구간은 사유일에서 역산한 완전한 블록만 인정한다", () => {
    const shortBlock = {
      from: "2026-03-04",
      to: "2026-03-31",
      reason: "BELOW_15_HOURS" as const,
      basis: "RETIREMENT_BENEFIT_ACT_ARTICLE_4" as const,
      evidenceRef: "HR-4-WEEK-HOURS",
      scheduledMinutes4Weeks: 3599,
      protectedPeriodExcluded: false as const,
    };
    const result = calculateSeverance({
      hireDate: "2025-01-01",
      lastEmploymentDate: "2026-03-31",
      evidence: evidence({
        serviceExclusions: [shortBlock],
        scheduledMinutes4Weeks: 3600,
      }),
    });
    expect(result).toMatchObject({
      status: "CALCULATED",
      totalServiceDays: 455,
      serviceDays: 427,
      serviceExcludedDays: 28,
      excludedDays: 0,
    });
    expect(
      codes(
        evidence({
          serviceExclusions: [
            { ...shortBlock, from: "2026-03-03", to: "2026-03-30" },
          ],
        }),
      ),
    ).toContain("SERVICE_EXCLUSION_HOURS_WINDOW");
    expect(
      severanceEvidence.safeParse({
        ...evidence(),
        serviceExclusions: [{ ...shortBlock, scheduledMinutes4Weeks: 3600 }],
      }).success,
    ).toBe(false);
  });
});
