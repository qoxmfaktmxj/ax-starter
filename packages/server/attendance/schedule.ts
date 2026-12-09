import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import type { Plan, WorkCalendarMark } from "../../contracts/day-work";
import { dayWorkPlans } from "../db/schema";
import { workCalendarDays } from "./calendar-tables";
import type { Tx } from "./service";

export async function lockWorkCalendar(tx: Tx, orgId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"work-calendar:" + orgId}, 0))`,
  );
}

export function effectiveWorkPlan(
  plan: Plan | null,
  date: string,
  mark?: WorkCalendarMark,
): Plan | null {
  if (!plan || !mark || plan.daysOff.includes(date)) return plan;
  if (mark.kind === "HOLIDAY")
    return { ...plan, daysOff: [...plan.daysOff, date] };
  const weekday = new Date(date + "T00:00:00Z").getUTCDay() || 7;
  return plan.weekdays.includes(weekday)
    ? plan
    : { ...plan, weekdays: [...plan.weekdays, weekday].sort((a, b) => a - b) };
}

export function loadWorkCalendar(
  tx: Tx,
  orgId: string,
  from: string,
  to: string,
) {
  return tx
    .select({
      id: workCalendarDays.id,
      date: workCalendarDays.date,
      kind: workCalendarDays.kind,
      name: workCalendarDays.name,
      rowVersion: workCalendarDays.rowVersion,
    })
    .from(workCalendarDays)
    .where(
      and(
        eq(workCalendarDays.orgId, orgId),
        gte(workCalendarDays.date, from),
        lte(workCalendarDays.date, to),
      ),
    )
    .orderBy(workCalendarDays.date);
}

export async function readEffectiveWorkPlan(
  tx: Tx,
  employeeId: string,
  orgId: string,
  date: string,
) {
  const [row] = await tx
    .select({ plan: dayWorkPlans.plan })
    .from(dayWorkPlans)
    .where(
      and(
        eq(dayWorkPlans.employeeId, employeeId),
        eq(dayWorkPlans.orgId, orgId),
        lte(dayWorkPlans.startDate, date),
        gte(dayWorkPlans.endDate, date),
      ),
    )
    .orderBy(asc(dayWorkPlans.startDate))
    .limit(1);
  if (!row) return null;
  const [mark] = await loadWorkCalendar(tx, orgId, date, date);
  return effectiveWorkPlan(row.plan, date, mark);
}
