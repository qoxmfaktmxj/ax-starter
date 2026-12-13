import { dayBounds, stateAfter } from "./attendance";
import { businessDate, businessUtcOffset } from "./time-zone";
import type { PunchKind } from "../contracts/attendance";
import type {
  Plan,
  WorkDay,
  WorkRegimeDay,
  WorkTotals,
} from "../contracts/day-work";
export function shiftDay(day: string, delta: number) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
export function weekStart(day: string) {
  return shiftDay(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7));
}
export function monthEnd(day: string) {
  const d = new Date(day.slice(0, 7) + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}
// 근무일 0시부터의 분. 익일 값은 1440분을 더한다.
export const planClock = (s: string, dayOffset?: 0 | 1) =>
  (dayOffset ?? 0) * 1440 + Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
export function isOvernight(p: Plan | null | undefined) {
  return p?.endDayOffset === 1;
}
export function planMinutes(p: Plan) {
  return (
    planClock(p.end, p.endDayOffset) -
    planClock(p.start) -
    (p.breakStart && p.breakEnd
      ? planClock(p.breakEnd, p.breakEndDayOffset) -
        planClock(p.breakStart, p.breakStartDayOffset)
      : 0)
  );
}
type Interval = { start: number; end: number };
// 출근/복귀부터 휴게/퇴근까지의 실근로 구간(ms). 닫히지 않은 구간은 넣지 않는다.
export function workedIntervals(events: WorkDay["events"]): Interval[] {
  const intervals: Interval[] = [];
  let opened: number | null = null;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (opened !== null && (event.kind === "OUT" || event.kind === "BREAK"))
      intervals.push({ start: opened, end: at });
    opened = stateAfter(event.kind) === "working" ? at : null;
  }
  return intervals;
}
const hour = 3600000;
// 구간을 서울 달력일로 나누고 각 날짜의 22:00~06:00 해당분을 함께 구한다.
function calendarShares(intervals: Interval[]) {
  const shares = new Map<string, { workedMs: number; nightMs: number }>();
  for (const { start, end } of intervals) {
    for (let cursor = start; cursor < end; ) {
      const date = businessDate(new Date(cursor));
      const bounds = dayBounds(date);
      const until = Math.min(end, +bounds.end);
      const overlap = (from: number, to: number) =>
        Math.max(0, Math.min(until, to) - Math.max(cursor, from));
      const share = shares.get(date) ?? { workedMs: 0, nightMs: 0 };
      share.workedMs += until - cursor;
      share.nightMs +=
        overlap(+bounds.start, +bounds.start + 6 * hour) +
        overlap(+bounds.start + 22 * hour, +bounds.end);
      shares.set(date, share);
      cursor = until;
    }
  }
  return shares;
}
function nightMs(intervals: Interval[]) {
  let sum = 0;
  for (const share of calendarShares(intervals).values()) sum += share.nightMs;
  return sum;
}
// 같은 교대의 타각은 출근일에 귀속한다. 자정을 넘긴 타각은 직전 근무일의
// 근무표가 익일 퇴근일 때만 그 근무일로 묶고, 그 밖에는 타각 날짜를 따른다.
export function assignShiftDates(
  events: { at: string; kind: PunchKind }[],
  prior: { kind?: PunchKind; date?: string },
  overnight: (date: string) => boolean,
): string[] {
  let state = stateAfter(prior.kind),
    shift = prior.date ?? null;
  return events.map((event) => {
    const date = businessDate(new Date(event.at));
    if (
      state === "off" ||
      event.kind === "IN" ||
      !shift ||
      (date !== shift && !(date === shiftDay(shift, 1) && overnight(shift)))
    )
      shift = date;
    state = stateAfter(event.kind);
    return shift;
  });
}
export function compareDay(
  date: string,
  plan: Plan | null,
  events: WorkDay["events"],
  prior: PunchKind | undefined,
  now: Date,
  regime?: WorkRegimeDay,
): WorkDay {
  const { start } = dayBounds(date);
  const scheduled =
    !!plan &&
    !plan.daysOff.includes(date) &&
    plan.weekdays.includes(new Date(date + "T00:00:00Z").getUTCDay() || 7);
  let state = stateAfter(prior);
  for (const event of events) state = stateAfter(event.kind);
  const intervals = workedIntervals(events);
  const workedMs = intervals.reduce((s, i) => s + i.end - i.start, 0);
  const night = nightMs(intervals);
  const first = events.find((e) => e.kind === "IN")?.at ?? null;
  const last = events.filter((e) => e.kind === "OUT").at(-1)?.at ?? null;
  let status: WorkDay["status"];
  if (+start > +now)
    status = scheduled ? "planned" : plan || regime ? "rest" : "unassigned";
  else if (stateAfter(prior) !== "off" && (scheduled || events.length))
    status = "review";
  else if (state !== "off" && events.length) status = "open";
  else if (events.length)
    status = scheduled ? "complete" : plan || regime ? "unscheduled" : "review";
  else if (scheduled)
    status =
      +now >=
      Date.parse(
        shiftDay(date, plan!.endDayOffset ?? 0) +
          "T" +
          plan!.end +
          ":00" +
          businessUtcOffset,
      )
        ? "missing"
        : "planned";
  else status = plan || regime ? "rest" : "unassigned";
  return {
    date,
    plan,
    ...(regime ? { regime } : {}),
    scheduled,
    planned: scheduled ? planMinutes(plan!) : 0,
    workedMs,
    ...(night ? { nightWorkedMs: night } : {}),
    first,
    last,
    status,
    events,
  };
}
// 근무일별 구간을 서울 달력일로 다시 모은다. 근무일 집계와 같은 날은
// 필드를 남기지 않아 기존 집계 버전과 마감 스냅샷 모양을 유지한다.
// keep에 든 날짜(마감 스냅샷)는 값을 바꾸지 않고 다른 날의 근거로만 쓴다.
export function applyCalendarDays(
  days: WorkDay[],
  keep: (day: WorkDay) => boolean = () => false,
) {
  const shares = new Map<
    string,
    { workedMs: number; nightMs: number; sources: Set<string> }
  >();
  for (const day of days)
    for (const [date, share] of calendarShares(workedIntervals(day.events))) {
      const total = shares.get(date) ?? {
        workedMs: 0,
        nightMs: 0,
        sources: new Set<string>(),
      };
      total.workedMs += share.workedMs;
      total.nightMs += share.nightMs;
      total.sources.add(day.date);
      shares.set(date, total);
    }
  for (const day of days) {
    if (keep(day)) continue;
    const share = shares.get(day.date);
    const worked = share?.workedMs ?? 0,
      night = share?.nightMs ?? 0;
    if (
      worked === day.workedMs &&
      night === (day.nightWorkedMs ?? 0) &&
      [...(share?.sources ?? [])].every((source) => source === day.date)
    )
      continue;
    day.calendarWorkedMs = worked;
    day.calendarNightWorkedMs = night;
    day.sourceWorkDates = [...(share?.sources ?? [])].sort();
  }
}
export function totals(days: WorkDay[]): WorkTotals {
  const sum = (pick: (day: WorkDay) => number) =>
    days.reduce((s, d) => s + pick(d), 0);
  const leaveMinutes = sum((day) => day.leaveMinutes ?? 0);
  const night = sum((d) => d.nightWorkedMs ?? 0);
  const calendar = days.some((d) => d.calendarWorkedMs !== undefined);
  return {
    ...(leaveMinutes > 0 ? { leaveMinutes } : {}),
    planned: sum((d) => d.planned),
    worked: Math.floor(sum((d) => d.workedMs) / 60000),
    issues: days.filter((d) => ["open", "missing", "review"].includes(d.status))
      .length,
    ...(night ? { nightWorkedMinutes: Math.floor(night / 60000) } : {}),
    ...(calendar
      ? {
          calendarWorkedMinutes: Math.floor(
            sum((d) => d.calendarWorkedMs ?? d.workedMs) / 60000,
          ),
          calendarNightWorkedMinutes: Math.floor(
            sum((d) => d.calendarNightWorkedMs ?? d.nightWorkedMs ?? 0) / 60000,
          ),
        }
      : {}),
  };
}
