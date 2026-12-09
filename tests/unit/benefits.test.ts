import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  benefitDecisionCommand,
  benefitPolicyCommand,
  benefitRequestCommand,
} from "../../packages/contracts/benefits";

it("복리후생 기준의 유효기간, 한도, 새 항목과 수정 항목의 버전을 검증한다", () => {
  const policy = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: null,
    code: "WELL-01",
    name: "건강 지원",
    limitAmount: 300_000,
    startsOn: "2026-01-01",
    endsOn: "2026-12-31",
    active: true,
  };
  expect(benefitPolicyCommand.safeParse(policy).success).toBe(true);
  for (const values of [
    { limitAmount: 1.5 },
    { limitAmount: 0 },
    { endsOn: "2025-12-31" },
    { startsOn: "2026-02-30" },
    { id: randomUUID() },
    { rowVersion: 1 },
  ]) {
    expect(
      benefitPolicyCommand.safeParse({ ...policy, ...values }).success,
    ).toBe(false);
  }
});

it("신청자가 사원이나 조직을 지정할 수 없고 반려에는 사유가 필요하다", () => {
  const application = {
    requestId: randomUUID(),
    policyId: randomUUID(),
    policyVersion: 1,
    amount: 1000,
    description: "합성 신청",
  };
  expect(benefitRequestCommand.safeParse(application).success).toBe(true);
  expect(
    benefitRequestCommand.safeParse({ ...application, orgId: randomUUID() })
      .success,
  ).toBe(false);
  expect(
    benefitDecisionCommand.safeParse({
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "REJECTED",
      reason: "  ",
    }).success,
  ).toBe(false);
});
