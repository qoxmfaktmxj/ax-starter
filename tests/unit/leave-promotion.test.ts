import { describe, expect, it } from "vitest";
import { leavePromotionCommand } from "../../packages/contracts/leave-promotion";
import {
  assessLeavePromotion,
  leaveExpiryBasis,
  leavePromotionSchedule,
  nextLeavePromotionAction,
  planDueOn,
  secondRequiredMinutes,
  secondWindowStart,
} from "../../packages/core/leave-promotion";

describe("연차 사용촉진 법정 기간", () => {
  it("1년 이상 권리는 만료 6개월 전 기준 10일, 회신 10일, 만료 2개월 전까지 지정한다", () => {
    const schedule = leavePromotionSchedule(
      "ANNUAL",
      "2026-08-15",
      "2027-08-14",
    );
    expect(schedule).toEqual({
      rule: "ANNUAL",
      firstStart: "2027-02-15",
      firstEnd: "2027-02-24",
      secondDeadline: "2027-06-14",
      expiresOn: "2027-08-14",
    });
    expect(planDueOn("2027-02-20")).toBe("2027-03-02");
    expect(secondWindowStart("2027-03-02", null)).toBe("2027-03-03");
    expect(secondWindowStart("2027-03-02", { submittedOn: "2027-02-25" })).toBe(
      "2027-02-25",
    );
  });

  it("회계연도 예시와 같이 12월 31일 만료는 7월 1일부터 10일과 10월 31일이다", () => {
    expect(
      leavePromotionSchedule("ANNUAL", "2026-01-01", "2026-12-31"),
    ).toMatchObject({
      firstStart: "2026-07-01",
      firstEnd: "2026-07-10",
      secondDeadline: "2026-10-31",
    });
  });

  it("최초 1년 월별 권리는 3개월 전 기준 10일과 1개월 전까지, 이후 발생분은 1개월 전 기준 5일과 10일 전까지다", () => {
    expect(
      leavePromotionSchedule("FIRST_YEAR_MONTHLY", "2026-02-01", "2026-12-31"),
    ).toEqual({
      rule: "FIRST_YEAR",
      firstStart: "2026-10-01",
      firstEnd: "2026-10-10",
      secondDeadline: "2026-11-30",
      expiresOn: "2026-12-31",
    });
    expect(
      leavePromotionSchedule("FIRST_YEAR_MONTHLY", "2026-10-01", "2026-12-31")
        .rule,
    ).toBe("FIRST_YEAR");
    expect(
      leavePromotionSchedule("FIRST_YEAR_MONTHLY", "2026-11-01", "2026-12-31"),
    ).toEqual({
      rule: "FIRST_YEAR_LATE",
      firstStart: "2026-12-01",
      firstEnd: "2026-12-05",
      secondDeadline: "2026-12-21",
      expiresOn: "2026-12-31",
    });
  });

  it("없는 날짜는 그 달 말일로 맞춘다", () => {
    expect(
      leavePromotionSchedule("ANNUAL", "2026-08-31", "2027-08-30"),
    ).toMatchObject({
      firstStart: "2027-02-28",
      firstEnd: "2027-03-09",
      secondDeadline: "2027-06-29",
    });
  });
});

describe("사용촉진 요건 판정", () => {
  const schedule = leavePromotionSchedule("ANNUAL", "2026-08-15", "2027-08-14");
  it("1차 기간 안 촉구와 기한 안 전체 계획 또는 기간 안 지정이 있어야 충족한다", () => {
    const first = { inWindow: true };
    expect(assessLeavePromotion({ schedule, today: "2027-02-10" })).toBe(
      "NOT_STARTED",
    );
    expect(assessLeavePromotion({ schedule, today: "2027-02-25" })).toBe(
      "NOT_MET",
    );
    expect(assessLeavePromotion({ schedule, today: "2027-02-21", first })).toBe(
      "IN_PROGRESS",
    );
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-03-01",
        first,
        plan: { onTime: true, minutes: 960, remainingMinutes: 960 },
      }),
    ).toBe("MET");
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-03-05",
        first,
        plan: { onTime: true, minutes: 480, remainingMinutes: 960 },
      }),
    ).toBe("IN_PROGRESS");
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-03-05",
        first,
        plan: { onTime: true, minutes: 480, remainingMinutes: 960 },
        second: { inWindow: true },
      }),
    ).toBe("MET");
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-06-20",
        first,
        second: { inWindow: false },
      }),
    ).toBe("NOT_MET");
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-06-15",
        first,
      }),
    ).toBe("NOT_MET");
    expect(
      assessLeavePromotion({
        schedule,
        today: "2027-03-01",
        first: { inWindow: false },
        plan: { onTime: true, minutes: 960, remainingMinutes: 960 },
      }),
    ).toBe("NOT_MET");
  });

  it("다음 처리와 기한을 계산한다", () => {
    const base = { schedule, remainingMinutes: 960 };
    expect(nextLeavePromotionAction({ ...base, today: "2027-01-10" })).toEqual({
      action: "FIRST_UPCOMING",
      dueOn: "2027-02-24",
    });
    expect(nextLeavePromotionAction({ ...base, today: "2027-02-20" })).toEqual({
      action: "FIRST_DUE",
      dueOn: "2027-02-24",
    });
    expect(nextLeavePromotionAction({ ...base, today: "2027-02-25" })).toEqual({
      action: "FIRST_LATE",
      dueOn: null,
    });
    expect(
      nextLeavePromotionAction({
        ...base,
        today: "2027-02-20",
        remainingMinutes: 0,
      }),
    ).toEqual({ action: "NO_BALANCE", dueOn: null });
    const first = { planDueOn: "2027-03-02" };
    expect(
      nextLeavePromotionAction({ ...base, today: "2027-02-26", first }),
    ).toEqual({ action: "AWAIT_PLAN", dueOn: "2027-03-02" });
    expect(
      nextLeavePromotionAction({ ...base, today: "2027-03-03", first }),
    ).toEqual({ action: "SECOND_DUE", dueOn: "2027-06-14" });
    expect(
      nextLeavePromotionAction({ ...base, today: "2027-06-15", first }),
    ).toEqual({ action: "SECOND_LATE", dueOn: null });
    expect(
      nextLeavePromotionAction({
        ...base,
        today: "2027-02-26",
        first,
        plan: { onTime: true, minutes: 960, remainingMinutes: 960 },
      }),
    ).toEqual({ action: "COMPLETE", dueOn: null });
    expect(
      nextLeavePromotionAction({
        ...base,
        today: "2027-02-26",
        first,
        plan: { onTime: true, minutes: 480, remainingMinutes: 960 },
      }),
    ).toEqual({ action: "SECOND_DUE", dueOn: "2027-06-14" });
    expect(
      nextLeavePromotionAction({
        ...base,
        today: "2027-04-01",
        first,
        second: {},
      }),
    ).toEqual({ action: "COMPLETE", dueOn: null });
    expect(
      nextLeavePromotionAction({ ...base, today: "2027-08-15", first }),
    ).toEqual({ action: "EXPIRED", dueOn: null });
  });

  it("2차 지정 필요 시간은 기한 안 계획을 뺀 잔여다", () => {
    expect(secondRequiredMinutes(960, null)).toBe(960);
    expect(secondRequiredMinutes(960, { onTime: true, minutes: 480 })).toBe(
      480,
    );
    expect(secondRequiredMinutes(960, { onTime: false, minutes: 480 })).toBe(
      960,
    );
    expect(secondRequiredMinutes(240, { onTime: true, minutes: 480 })).toBe(0);
  });
});

describe("미사용 연차 산정 근거", () => {
  it("미사용 분, 일수 환산, 보상 필요 여부를 기록한다", () => {
    const lot = {
      minutes: 7200,
      manualOffsetMinutes: 480,
      usedMinutes: 4800,
      pendingMinutes: 0,
      dailyMinutes: 480,
    };
    expect(leaveExpiryBasis({ ...lot, promotionStatus: "NOT_MET" })).toEqual({
      unusedMinutes: 1920,
      unusedDays: 4,
      payoutRequired: true,
    });
    expect(leaveExpiryBasis({ ...lot, promotionStatus: "MET" })).toEqual({
      unusedMinutes: 1920,
      unusedDays: 4,
      payoutRequired: false,
    });
    expect(
      leaveExpiryBasis({
        ...lot,
        usedMinutes: 6720,
        promotionStatus: "NOT_MET",
      }),
    ).toEqual({ unusedMinutes: 0, unusedDays: 0, payoutRequired: false });
    expect(
      leaveExpiryBasis({
        ...lot,
        dailyMinutes: null,
        pendingMinutes: 480,
        usedMinutes: 4320,
        promotionStatus: "NOT_MET",
      }),
    ).toEqual({ unusedMinutes: 1920, unusedDays: null, payoutRequired: null });
    expect(
      leaveExpiryBasis({
        ...lot,
        usedMinutes: 6420,
        promotionStatus: "NOT_MET",
      }).unusedDays,
    ).toBe(0.625);
  });
});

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
