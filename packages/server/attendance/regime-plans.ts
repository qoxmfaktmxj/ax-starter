import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { Plan } from "../../contracts/day-work";
import type { WorkRegimeAssignment } from "../../contracts/work-regimes";
import { shiftDay } from "../../core/day-work";
import type { Tx } from "./service";
import {
  workRegimeAssignments as assignments,
  workRegimeSettlements as settlements,
} from "./regime-tables";

export type RegimePlan = {
  assignmentId: string;
  kind: WorkRegimeAssignment["kind"];
  plan: Plan | null;
  standardDayMinutes?: number;
};

export function regimeDayPlan(
  date: string,
  day: WorkRegimeAssignment["days"][number] | undefined,
): Plan | null {
  return day
    ? {
        from: date,
        to: date,
        weekdays: [new Date(date + "T00:00:00Z").getUTCDay() || 7],
        daysOff: [],
        start: day.start,
        end: day.end,
        breakStart: day.breakStart ?? null,
        breakEnd: day.breakEnd ?? null,
      }
    : null;
}

export async function listRegimePlans(
  tx: Tx,
  range: {
    employeeId: string;
    orgId: string;
    from: string;
    to: string;
  },
): Promise<Map<string, RegimePlan>> {
  const rows = await tx
    .select({
      id: assignments.id,
      from: assignments.from,
      to: assignments.to,
      assignment: assignments.assignment,
    })
    .from(assignments)
    .where(
      and(
        eq(assignments.employeeId, range.employeeId),
        eq(assignments.orgId, range.orgId),
        lte(assignments.from, range.to),
        gte(assignments.to, range.from),
      ),
    )
    .orderBy(asc(assignments.from));
  const planned = new Map<string, RegimePlan>();
  for (const row of rows) {
    const from = range.from < row.from ? row.from : range.from;
    const to = range.to > row.to ? row.to : range.to;
    const days = new Map(row.assignment.days.map((day) => [day.date, day]));
    for (let date = from; date <= to; date = shiftDay(date, 1)) {
      planned.set(date, {
        assignmentId: row.id,
        kind: row.assignment.kind,
        plan: regimeDayPlan(date, days.get(date)),
        ...(row.assignment.standardDayMinutes
          ? { standardDayMinutes: row.assignment.standardDayMinutes }
          : {}),
      });
    }
  }
  return planned;
}

export async function hasRegimeSettlement(
  tx: Tx,
  employeeId: string,
  from: string,
  to = from,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: settlements.assignmentId })
    .from(settlements)
    .where(
      and(
        eq(settlements.employeeId, employeeId),
        lte(settlements.from, to),
        gte(settlements.to, from),
      ),
    )
    .limit(1);
  return Boolean(row);
}
