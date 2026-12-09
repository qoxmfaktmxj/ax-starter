import type { WorkDay } from "../../contracts/day-work";
import type { PayrollRegimeBasis } from "../../contracts/payroll";
import { totals } from "../../core/day-work";

export function payrollRegimeBasis(days: WorkDay[]): PayrollRegimeBasis[] {
  const periods = new Map<string, WorkDay[]>();
  for (const day of days) {
    if (!day.regime) continue;
    const group = periods.get(day.regime.assignmentId) ?? [];
    group.push(day);
    periods.set(day.regime.assignmentId, group);
  }
  return [...periods.values()].map((group) => {
    const first = group[0];
    const summary = totals(group);
    return {
      ...first.regime!,
      from: first.date,
      to: group.at(-1)!.date,
      plannedMinutes: summary.planned,
      workedMinutes: summary.worked,
      approvedLeaveMinutes: summary.leaveMinutes ?? 0,
    };
  });
}
