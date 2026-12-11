import { describe, expect, it } from "vitest";
import { planFields, workCommand } from "../../packages/contracts/day-work";
import {
  applyCalendarDays,
  assignShiftDates,
  compareDay,
  planMinutes,
  totals,
} from "../../packages/core/day-work";
import {
  leaveSegments,
  segmentMinutes,
} from "../../packages/server/leave/calculation";
import { reflectApprovedLeave } from "../../packages/server/leave/settlement";
import type { PunchKind } from "../../packages/contracts/attendance";

const at = (day: string, clock: string) =>
  new Date(day + "T" + clock + ":00+09:00").toISOString();
const events = (rows: [string, string, PunchKind][]) =>
  rows.map(([day, clock, kind]) => ({
    at: at(day, clock),
    kind,
    corrected: false,
  }));
const night = (from: string, to: string, more: Record<string, unknown> = {}) =>
  planFields.parse({
    from,
    to,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    start: "21:00",
    end: "06:00",
    endDayOffset: 1,
    breakStart: "00:30",
    breakStartDayOffset: 1,
    breakEnd: "01:30",
    breakEndDayOffset: 1,
    ...more,
  });

describe("자정을 넘는 교대 계약", () => {
  it("익일 종료와 휴게 일자를 받고 기존 근무표는 필드 추가 없이 그대로 읽는다", () => {
    expect(planMinutes(night("2026-12-01", "2026-12-31"))).toBe(480);
    const legacy = {
      from: "2026-12-01",
      to: "2026-12-31",
      weekdays: [1, 2, 3, 4, 5],
      daysOff: [],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    };
    expect(planFields.parse(legacy)).toEqual(legacy);
    expect(
      planFields.safeParse({
        ...legacy,
        start: "21:00",
        end: "06:00",
        breakStart: null,
        breakEnd: null,
      }).success,
    ).toBe(false);
  });
  it("24시간을 넘는 교대, 익일 표시 없는 익일 휴게, 근무 밖 휴게를 거절한다", () => {
    const base = night("2026-12-01", "2026-12-31");
    for (const wrong of [
      { end: "22:00" },
      { endDayOffset: 0, breakStartDayOffset: 0, breakEndDayOffset: 0 },
      { breakStart: "20:00", breakStartDayOffset: 0 },
      { breakEnd: "06:30" },
      { breakStartDayOffset: 1, breakEndDayOffset: 0 },
    ])
      expect(planFields.safeParse({ ...base, ...wrong }).success).toBe(false);
    expect(
      planFields.safeParse({
        ...base,
        breakStart: "23:00",
        breakStartDayOffset: 0,
        breakEnd: "00:00",
        breakEndDayOffset: 1,
      }).success,
    ).toBe(true);
  });
  it("정정 타각은 근무일 기준 익일 표시를 받는다", () => {
    const parsed = workCommand.parse({
      type: "request",
      id: crypto.randomUUID(),
      day: "2026-12-01",
      reason: "익일 퇴근 누락",
      entries: [{ kind: "OUT", time: "06:00", dayOffset: 1 }],
    });
    expect(parsed.type === "request" && parsed.entries[0].dayOffset).toBe(1);
  });
});

describe("자정을 넘는 교대 집계", () => {
  it("21:00~익일 06:00, 휴게 00:30~01:30은 실근로 480분, 시작일 180분/익일 300분, 야간 420분이다", () => {
    const date = "2026-12-01",
      next = "2026-12-02";
    const shift = events([
      [date, "21:00", "IN"],
      [next, "00:30", "BREAK"],
      [next, "01:30", "RESUME"],
      [next, "06:00", "OUT"],
    ]);
    const day = compareDay(
      date,
      night(date, next),
      shift,
      undefined,
      new Date(at(next, "07:00")),
    );
    expect(day).toMatchObject({
      planned: 480,
      workedMs: 480 * 60000,
      nightWorkedMs: 420 * 60000,
      status: "complete",
    });
    const following = compareDay(
      next,
      night(date, next),
      [],
      undefined,
      new Date(at(next, "07:00")),
    );
    expect(following.status).toBe("planned");
    applyCalendarDays([day, following]);
    expect(day).toMatchObject({
      calendarWorkedMs: 180 * 60000,
      calendarNightWorkedMs: 120 * 60000,
      sourceWorkDates: [date],
    });
    expect(following).toMatchObject({
      workedMs: 0,
      calendarWorkedMs: 300 * 60000,
      calendarNightWorkedMs: 300 * 60000,
      sourceWorkDates: [date],
    });
  });

  it("12월 31일 22:00~1월 1일 06:00, 휴게 02:00~02:30은 12월 120분, 1월 330분으로 나누고 퇴근 전에는 미확정이다", () => {
    const date = "2026-12-31",
      next = "2027-01-01";
    const plan = night(date, next, {
      start: "22:00",
      breakStart: "02:00",
      breakEnd: "02:30",
    });
    const opened = compareDay(
      date,
      plan,
      events([[date, "22:00", "IN"]]),
      undefined,
      new Date(at(next, "03:00")),
    );
    expect(opened.status).toBe("open");
    expect(totals([opened]).issues).toBe(1);
    const shift = events([
      [date, "22:00", "IN"],
      [next, "02:00", "BREAK"],
      [next, "02:30", "RESUME"],
      [next, "06:00", "OUT"],
    ]);
    const done = compareDay(
      date,
      plan,
      shift,
      undefined,
      new Date(at(next, "07:00")),
    );
    const newYear = compareDay(
      next,
      plan,
      [],
      undefined,
      new Date(at(next, "07:00")),
    );
    applyCalendarDays([done, newYear]);
    expect(done.workedMs).toBe(450 * 60000);
    expect(totals([done])).toMatchObject({
      worked: 450,
      calendarWorkedMinutes: 120,
      nightWorkedMinutes: 450,
      calendarNightWorkedMinutes: 120,
    });
    expect(totals([newYear])).toMatchObject({
      worked: 0,
      calendarWorkedMinutes: 330,
      calendarNightWorkedMinutes: 330,
    });
  });

  it("예정 휴게와 겹친 승인 휴가는 60분만 인정하고 실근로 420분, 야간 360분이다", () => {
    const date = "2026-12-07",
      next = "2026-12-08";
    const plan = night(date, next, {
      breakStart: "01:00",
      breakEnd: "02:00",
    });
    const segments = leaveSegments(plan, date, "00:30", "02:30", 1, 1);
    expect(segments).toEqual([
      { start: 1470, end: 1500 },
      { start: 1560, end: 1590 },
    ]);
    expect(segmentMinutes(segments)).toBe(60);
    const day = compareDay(
      date,
      plan,
      events([
        [date, "21:00", "IN"],
        [next, "00:30", "BREAK"],
        [next, "02:30", "RESUME"],
        [next, "06:00", "OUT"],
      ]),
      undefined,
      new Date(at(next, "07:00")),
    );
    reflectApprovedLeave(day, segments);
    expect(day).toMatchObject({
      planned: 480,
      leaveMinutes: 60,
      workedMs: 420 * 60000,
      nightWorkedMs: 360 * 60000,
    });
  });
});

describe("익일 타각의 교대 귀속", () => {
  const rows = events([
    ["2026-12-01", "21:00", "IN"],
    ["2026-12-02", "06:00", "OUT"],
    ["2026-12-02", "21:00", "IN"],
  ]);
  it("익일 퇴근 근무표가 있는 근무일은 다음 날 새벽 퇴근을 시작일에 귀속한다", () => {
    expect(assignShiftDates(rows, {}, () => true)).toEqual([
      "2026-12-01",
      "2026-12-01",
      "2026-12-02",
    ]);
  });
  it("당일 근무표에서 넘어간 기록은 기존처럼 다음 날 검토 대상으로 남긴다", () => {
    expect(assignShiftDates(rows, {}, () => false)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-02",
    ]);
  });
});
