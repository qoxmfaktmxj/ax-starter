import type { Plan } from "../../contracts/day-work";
import type { LeaveSegment } from "../../contracts/leave";
import { planClock } from "../../core/day-work";

// 구간 값은 근무일 0시부터의 분이다. 익일 시각은 1440 이상이다.
export function leaveSegments(
  plan: Plan | undefined | null,
  date: string,
  start: string,
  end: string,
  startDayOffset: 0 | 1 = 0,
  endDayOffset: 0 | 1 = 0,
): LeaveSegment[] {
  if (
    !plan ||
    plan.daysOff.includes(date) ||
    !plan.weekdays.includes(new Date(date + "T00:00:00Z").getUTCDay() || 7)
  )
    return [];

  const from = planClock(plan.start),
    to = planClock(plan.end, plan.endDayOffset);
  const blocks =
    plan.breakStart && plan.breakEnd
      ? [
          [from, planClock(plan.breakStart, plan.breakStartDayOffset)],
          [planClock(plan.breakEnd, plan.breakEndDayOffset), to],
        ]
      : [[from, to]];
  return blocks
    .map(([blockStart, blockEnd]) => ({
      start: Math.max(blockStart, planClock(start, startDayOffset)),
      end: Math.min(blockEnd, planClock(end, endDayOffset)),
    }))
    .filter((block) => block.start < block.end);
}

export function segmentMinutes(segments: LeaveSegment[]) {
  return segments.reduce((total, { start, end }) => total + end - start, 0);
}

export function overlap(left: LeaveSegment[], right: LeaveSegment[]) {
  return left.some((a) =>
    right.some((b) => a.start < b.end && b.start < a.end),
  );
}
