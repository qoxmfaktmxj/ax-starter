import { dayBounds, stateAfter } from "./attendance";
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
const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
export function planMinutes(p: Plan) {
  return (
    minutes(p.end) -
    minutes(p.start) -
    (p.breakStart && p.breakEnd
      ? minutes(p.breakEnd) - minutes(p.breakStart)
      : 0)
  );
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
  let state = stateAfter(prior),
    opened: number | null = null,
    workedMs = 0;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (opened !== null && (event.kind === "OUT" || event.kind === "BREAK"))
      workedMs += at - opened;
    state = stateAfter(event.kind);
    opened = state === "working" ? at : null;
  }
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
      +now >= Date.parse(date + "T" + plan!.end + ":00+09:00")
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
    first,
    last,
    status,
    events,
  };
}
export function totals(days: WorkDay[]): WorkTotals {
  const leaveMinutes = days.reduce(
    (sum, day) => sum + (day.leaveMinutes ?? 0),
    0,
  );
  return {
    ...(leaveMinutes > 0 ? { leaveMinutes } : {}),
    planned: days.reduce((s, d) => s + d.planned, 0),
    worked: Math.floor(days.reduce((s, d) => s + d.workedMs, 0) / 60000),
    issues: days.filter((d) => ["open", "missing", "review"].includes(d.status))
      .length,
  };
}
