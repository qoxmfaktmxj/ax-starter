import { expect, it } from "vitest";
import { severanceEvidence } from "../../packages/contracts/severance";

const evidence = {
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
};
const personalLeave = {
  from: "2025-05-01",
  to: "2025-05-03",
  reason: "AGREED_PERSONAL_LEAVE",
  basis: "COLLECTIVE_AGREEMENT",
  evidenceRef: "HR-CBA-PERSONAL-LEAVE",
  protectedPeriodExcluded: false,
};
const accepts = (overrides: object) =>
  severanceEvidence.safeParse({ ...evidence, ...overrides }).success;

it("퇴직금 근거 계약은 음수 임금과 근거가 어긋난 제외 기간을 거부한다", () => {
  expect(accepts({})).toBe(true);
  expect(accepts({ serviceExclusions: [personalLeave] })).toBe(true);
  expect(
    accepts({ wagePeriods: [{ ...evidence.wagePeriods[0], amount: "-100" }] }),
  ).toBe(false);
  expect(
    accepts({
      serviceExclusions: [{ ...personalLeave, protectedPeriodExcluded: true }],
    }),
  ).toBe(false);
  const shortBlock = {
    ...personalLeave,
    reason: "BELOW_15_HOURS",
    basis: "RETIREMENT_BENEFIT_ACT_ARTICLE_4",
  };
  expect(
    accepts({
      serviceExclusions: [{ ...shortBlock, scheduledMinutes4Weeks: 3599 }],
    }),
  ).toBe(true);
  expect(
    accepts({
      serviceExclusions: [{ ...shortBlock, scheduledMinutes4Weeks: 3600 }],
    }),
  ).toBe(false);
});
