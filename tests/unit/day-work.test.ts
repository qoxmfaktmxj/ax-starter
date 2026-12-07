import { describe, it, expect } from "vitest";
import {
  compareDay,
  weekStart,
  monthEnd,
  totals,
} from "../../packages/core/day-work";
import { planFields } from "../../packages/contracts/day-work";
describe("기본 주간근무", () => {
  const day = "2026-11-30",
    plan = planFields.parse({
      from: day,
      to: day,
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
      weekdays: [1, 2, 3, 4, 5],
    });
  const now = new Date("2026-12-01T00:00:00+09:00");
  it("예정보다 10분 늦게 출퇴근해도 예정과 실제가 각각 480분이다", () => {
    const events = (["IN", "BREAK", "RESUME", "OUT"] as const).map(
      (kind, i) => ({
        kind,
        corrected: false,
        at: new Date(
          day + "T" + ["09:10", "12:00", "13:00", "18:10"][i] + ":00+09:00",
        ).toISOString(),
      }),
    );
    const d = compareDay(day, plan, events, undefined, now);
    expect(d).toMatchObject({
      planned: 480,
      status: "complete",
      workedMs: 480 * 60000,
      first: events[0].at,
      last: events[3].at,
    });
    expect(totals([d])).toEqual({ planned: 480, worked: 480, issues: 0 });
  });
  it("누락된 퇴근은 주말까지 근무시간으로 추정하지 않는다", () => {
    expect(
      compareDay(
        day,
        plan,
        [{ kind: "IN", at: day + "T09:00:00+09:00", corrected: false }],
        undefined,
        now,
      ),
    ).toMatchObject({ status: "open", workedMs: 0 });
    expect(compareDay("2026-11-29", null, [], "IN", now)).toMatchObject({
      status: "unassigned",
      workedMs: 0,
    });
  });
  it("누락과 미배정, 휴무를 구분하고 월요일 시작 주와 월 경계를 구한다", () => {
    expect(compareDay(day, plan, [], undefined, now).status).toBe("missing");
    expect(compareDay(day, null, [], undefined, now).status).toBe("unassigned");
    expect(
      compareDay(day, { ...plan, daysOff: [day] }, [], undefined, now).status,
    ).toBe("rest");
    expect(weekStart("2027-01-01")).toBe("2026-12-28");
    expect(monthEnd("2024-02-01")).toBe("2024-02-29");
  });
});
