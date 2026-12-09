import type { Plan } from "../../contracts/day-work";
import type { LeaveSegment } from "../../contracts/leave";

const minutes = (clock: string) =>
  Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

export function leaveSegments(
  plan: Plan | undefined | null,
  date: string,
  start: string,
  end: string,
): LeaveSegment[] {
  if (
    !plan ||
    plan.daysOff.includes(date) ||
    !plan.weekdays.includes(new Date(date + "T00:00:00Z").getUTCDay() || 7)
  )
    return [];

  const blocks =
    plan.breakStart && plan.breakEnd
      ? [
          [plan.start, plan.breakStart],
          [plan.breakEnd, plan.end],
        ]
      : [[plan.start, plan.end]];
  return blocks
    .map(([from, to]) => ({
      start: Math.max(minutes(from), minutes(start)),
      end: Math.min(minutes(to), minutes(end)),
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
