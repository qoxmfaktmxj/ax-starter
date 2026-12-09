import { expect, it } from "vitest";
import { planFields } from "../../packages/contracts/day-work";
import { compareDay, totals } from "../../packages/core/day-work";
import {
  leaveSegments,
  segmentMinutes,
} from "../../packages/server/leave/calculation";
import { reflectApprovedLeave } from "../../packages/server/leave/settlement";

it("휴게 중 시간을 제외하고 예정/휴가/타각을 분리한다", () => {
  const date = "2024-02-12";
  const plan = planFields.parse({
    from: date,
    to: "2024-02-13",
    weekdays: [1, 2],
    daysOff: ["2024-02-13"],
    start: "09:00",
    end: "18:00",
    breakStart: "12:00",
    breakEnd: "13:00",
  });
  const part = leaveSegments(plan, date, "11:30", "13:30");
  expect(part).toEqual([
    { start: 690, end: 720 },
    { start: 780, end: 810 },
  ]);
  expect(segmentMinutes(part)).toBe(60);
  expect(leaveSegments(plan, "2024-02-13", "09:00", "18:00")).toEqual([]);
  const now = new Date("2024-03-01T08:00:00Z");
  const before = compareDay(date, plan, [], undefined, now);
  expect(totals([before])).toEqual({ planned: 480, worked: 0, issues: 1 });
  reflectApprovedLeave(before, part);
  expect(totals([before])).toEqual({
    planned: 480,
    leaveMinutes: 60,
    worked: 0,
    issues: 1,
  });
  const full = leaveSegments(plan, date, "08:30", "19:00");
  reflectApprovedLeave(before, full);
  expect(before.status).toBe("leave");
  expect(totals([before])).toEqual({
    planned: 480,
    leaveMinutes: 480,
    worked: 0,
    issues: 0,
  });
});
