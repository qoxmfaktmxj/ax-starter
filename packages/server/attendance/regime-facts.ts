import { and, asc, desc, eq, gte, lt, lte } from "drizzle-orm";
import type { PunchKind } from "../../contracts/attendance";
import type { WorkDay } from "../../contracts/day-work";
import type {
  WorkRegimeAssignment,
  WorkRegimeFact,
} from "../../contracts/work-regimes";
import { dayBounds, nextPunches, stateAfter } from "../../core/attendance";
import { businessDate } from "../../core/time-zone";
import { compareDay, shiftDay } from "../../core/day-work";
import {
  attendancePunches as punches,
  dayWorkClosures,
  punchCorrections,
} from "../db/schema";
import { getSettlementLeaves, reflectApprovedLeave } from "../leave/settlement";
import { regimeDayPlan } from "./regime-plans";
import type { Tx } from "./service";

type Pulse = { at: Date; kind: PunchKind; orgId: string };
type Interval = { start: number; end: number };
const pulseColumns = {
  at: punches.at,
  kind: punches.kind,
  orgId: punches.orgId,
};

function confirmedIntervals(
  before: Pulse | undefined,
  events: Pulse[],
  orgId: string,
  start: Date,
  end: Date,
) {
  const intervals: Interval[] = [];
  const incomplete: Interval[] = [];
  let prior = before?.orgId === orgId ? before.kind : undefined;
  let working = stateAfter(prior) === "working" ? +start : null;
  let unresolved = stateAfter(prior) !== "off" ? +start : null;
  for (const entry of events) {
    const at = +entry.at;
    const legal =
      entry.orgId === orgId &&
      nextPunches[stateAfter(prior)].includes(entry.kind);
    if (!legal) {
      incomplete.push({ start: unresolved ?? at, end: Math.min(at + 1, +end) });
      prior = undefined;
      working = null;
      unresolved = null;
      continue;
    }
    if (working !== null && stateAfter(entry.kind) !== "working") {
      const upTo = Math.min(at, +end);
      if (upTo > working) intervals.push({ start: working, end: upTo });
    }
    prior = entry.kind;
    working = stateAfter(prior) === "working" ? at : null;
    unresolved = stateAfter(prior) === "off" ? null : (unresolved ?? at);
  }
  if (unresolved !== null && unresolved < +end)
    incomplete.push({ start: unresolved, end: +end });
  return { intervals, incomplete };
}

function dailySegments(intervals: Interval[], start: Date, end: Date) {
  return intervals.map((interval) => ({
    start: (Math.max(interval.start, +start) - +start) / 60000,
    end: (Math.min(interval.end, +end) - +start) / 60000,
  }));
}

function frozenWorkSegments(day: WorkDay, orgId: string) {
  if (!Array.isArray(day.events)) return undefined;
  const { start, end } = dayBounds(day.date);
  const events = day.events.map(({ at, kind }) => ({
    at: new Date(at),
    kind,
    orgId,
  }));
  if (
    events.some(
      ({ at }, index) =>
        !Number.isFinite(+at) ||
        at < start ||
        at >= end ||
        (index > 0 && +at <= +events[index - 1].at),
    )
  )
    return undefined;
  const { intervals, incomplete } = confirmedIntervals(
    undefined,
    events,
    orgId,
    start,
    end,
  );
  if (
    incomplete.length ||
    intervals.reduce((total, part) => total + part.end - part.start, 0) !==
      day.workedMs
  )
    return undefined;
  return dailySegments(intervals, start, end);
}

export async function readWorkRegimeFacts(
  tx: Tx,
  employeeId: string,
  orgId: string,
  assignment: WorkRegimeAssignment,
  from: string,
  through: string,
  now: Date,
): Promise<WorkRegimeFact[]> {
  const today = businessDate(now);
  const throughToday = through < today ? through : today;
  if (throughToday < from) return [];
  const start = dayBounds(from).start;
  const end = dayBounds(throughToday).end;
  const [before] = await tx
    .select(pulseColumns)
    .from(punches)
    .where(and(eq(punches.employeeId, employeeId), lt(punches.at, start)))
    .orderBy(desc(punches.at), desc(punches.seq))
    .limit(1);
  const events = await tx
    .select(pulseColumns)
    .from(punches)
    .where(
      and(
        eq(punches.employeeId, employeeId),
        gte(punches.at, start),
        lt(punches.at, end),
        lte(punches.at, now),
      ),
    )
    .orderBy(asc(punches.at), asc(punches.seq));
  const [boundary] = await tx
    .select(pulseColumns)
    .from(punches)
    .where(
      and(
        eq(punches.employeeId, employeeId),
        gte(punches.at, end),
        lte(punches.at, now),
      ),
    )
    .orderBy(asc(punches.at), asc(punches.seq))
    .limit(1);
  const { intervals, incomplete } = confirmedIntervals(
    before,
    boundary ? [...events, boundary] : events,
    orgId,
    start,
    end,
  );
  const monthly = await tx
    .select({ month: dayWorkClosures.month, days: dayWorkClosures.days })
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, employeeId),
        eq(dayWorkClosures.orgId, orgId),
        gte(dayWorkClosures.month, from.slice(0, 7)),
        lte(dayWorkClosures.month, throughToday.slice(0, 7)),
      ),
    );
  const fixed = new Map(
    monthly.flatMap(({ days }) => days.map((day) => [day.date, day] as const)),
  );
  const closedMonths = new Set(monthly.map(({ month }) => month));
  const corrections = await tx
    .select({ date: punchCorrections.day })
    .from(punchCorrections)
    .where(
      and(
        eq(punchCorrections.employeeId, employeeId),
        eq(punchCorrections.orgId, orgId),
        eq(punchCorrections.status, "pending"),
        gte(punchCorrections.day, from),
        lte(punchCorrections.day, throughToday),
      ),
    );
  const pending = new Set(corrections.map((row) => row.date));
  const leaves = await getSettlementLeaves(
    tx,
    employeeId,
    orgId,
    from,
    throughToday,
  );
  const planned = new Map(assignment.days.map((day) => [day.date, day]));
  const facts: WorkRegimeFact[] = [];
  for (let date = from; date <= throughToday; date = shiftDay(date, 1)) {
    const day = fixed.get(date);
    if (day) {
      const workedSegments = frozenWorkSegments(day, orgId);
      facts.push({
        date,
        actualMinutes: Math.floor(day.workedMs / 60000),
        paidAbsenceMinutes: 0,
        approvedAbsenceMinutes: day.leaveMinutes ?? 0,
        status: ["open", "missing", "review"].includes(day.status)
          ? "PENDING"
          : "CONFIRMED",
        ...(day.first ? { first: day.first } : {}),
        ...(day.last ? { last: day.last } : {}),
        ...(workedSegments ? { workedSegments } : {}),
        ...(day.approvedAbsenceSegments !== undefined
          ? { approvedAbsenceSegments: day.approvedAbsenceSegments }
          : !day.leaveMinutes
            ? { approvedAbsenceSegments: [] }
            : {}),
      });
      continue;
    }
    if (closedMonths.has(date.slice(0, 7))) {
      facts.push({
        date,
        actualMinutes: 0,
        paidAbsenceMinutes: 0,
        status: "PENDING",
      });
      continue;
    }
    const { start: dayStart, end: dayEnd } = dayBounds(date);
    const parts = intervals.filter(
      (part) => part.start < +dayEnd && part.end > +dayStart,
    );
    const worked = parts.reduce(
      (sum, part) =>
        sum + Math.min(part.end, +dayEnd) - Math.max(part.start, +dayStart),
      0,
    );
    const dateLeaves = leaves.filter((leave) => leave.date === date);
    const expected = compareDay(
      date,
      regimeDayPlan(date, planned.get(date)),
      [],
      undefined,
      now,
    );
    reflectApprovedLeave(
      expected,
      dateLeaves
        .filter((leave) => leave.status === "APPROVED")
        .flatMap((leave) => leave.segments),
    );
    const pendingEvidence =
      pending.has(date) ||
      dateLeaves.some((leave) => leave.status === "PENDING") ||
      incomplete.some((part) => part.start < +dayEnd && part.end > +dayStart) ||
      parts.some((part) => part.start < +dayStart || part.end > +dayEnd) ||
      (date === from &&
        before?.orgId === orgId &&
        stateAfter(before.kind) !== "off") ||
      (expected.scheduled && worked === 0 && expected.status !== "leave");
    facts.push({
      date,
      actualMinutes: Math.floor(worked / 60000),
      paidAbsenceMinutes: 0,
      approvedAbsenceMinutes: expected.leaveMinutes ?? 0,
      status: pendingEvidence ? "PENDING" : "CONFIRMED",
      workedSegments: dailySegments(parts, dayStart, dayEnd),
      approvedAbsenceSegments: expected.approvedAbsenceSegments ?? [],
      ...(parts.length
        ? {
            first: new Date(Math.max(parts[0].start, +dayStart)).toISOString(),
            last: new Date(Math.min(parts.at(-1)!.end, +dayEnd)).toISOString(),
          }
        : {}),
    });
  }
  return facts;
}
