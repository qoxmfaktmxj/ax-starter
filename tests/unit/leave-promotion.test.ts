import { describe, expect, it } from "vitest";
import { leavePromotionCommand } from "../../packages/contracts/leave-promotion";

describe("명령 계약", () => {
  it("같은 날짜 중복과 범위 밖 분을 거부한다", () => {
    const base = {
      action: "submitPlan",
      requestId: "11111111-1111-4111-8111-111111111111",
      entitlementId: "22222222-2222-4222-8222-222222222222",
      rowVersion: 1,
    };
    expect(
      leavePromotionCommand.safeParse({
        ...base,
        entries: [
          { date: "2027-03-10", minutes: 480 },
          { date: "2027-03-10", minutes: 240 },
        ],
      }).success,
    ).toBe(false);
    expect(
      leavePromotionCommand.safeParse({
        ...base,
        entries: [{ date: "2027-03-10", minutes: 0 }],
      }).success,
    ).toBe(false);
    expect(
      leavePromotionCommand.safeParse({
        ...base,
        entries: [{ date: "2027-03-10", minutes: 480 }],
      }).success,
    ).toBe(true);
  });
});
