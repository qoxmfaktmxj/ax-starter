import { describe, it, expect } from "vitest";
import {
  dayBounds,
  nextPunches,
  summarizeDay,
} from "../../packages/core/attendance";
import { businessDate } from "../../packages/core/time-zone";
import type { PunchKind } from "../../packages/contracts/attendance";

describe("서울 날짜별 타각 집계", () => {
  const start = dayBounds("2026-12-07").start;
  function at(minutes: number) {
    return new Date(start.getTime() + minutes * 60000);
  }
  function event(minutes: number, kind: PunchKind) {
    return { id: String(minutes), at: at(minutes).toISOString(), kind };
  }
  it("실제 휴게만 제외하고 재출근 구간을 합산한 뒤 분으로 표시한다", () => {
    const r = summarizeDay(start, at(1000), undefined, [
      event(540, "IN"),
      event(720.75, "BREAK"),
      event(751.25, "RESUME"),
      event(960, "OUT"),
      event(970, "IN"),
      event(980, "OUT"),
    ]);
    expect(r.workedMinutes).toBe(399);
    expect(r.state).toBe("off");
  });
  it("야간 근무는 서울 자정에서 나누고 이전 날 시작한 휴게는 더하지 않는다", () => {
    expect(start.toISOString()).toBe("2026-12-06T15:00:00.000Z");
    expect(businessDate(start)).toBe("2026-12-07");
    expect(
      summarizeDay(start, at(75), "IN", [
        event(30, "BREAK"),
        event(60, "RESUME"),
      ]),
    ).toMatchObject({ carriedIn: true, workedMinutes: 45, state: "working" });
    expect(
      summarizeDay(start, at(40), "BREAK", [event(30, "OUT")]).workedMinutes,
    ).toBe(0);
  });
  it("짧은 구간을 따로 버리지 않고 분 미만의 원시 시간을 누적한다", () => {
    expect(
      summarizeDay(start, at(5), undefined, [
        event(1, "IN"),
        event(1.6, "OUT"),
        event(2, "IN"),
        event(2.6, "OUT"),
      ]).workedMinutes,
    ).toBe(1);
    expect(nextPunches.off).toEqual(["IN"]);
  });
});
