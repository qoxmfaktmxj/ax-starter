import { and, eq, gte, inArray, lte } from "drizzle-orm";
import type { WorkDay } from "../../contracts/day-work";
import type { LeaveSegment } from "../../contracts/leave";
import type { Tx } from "../attendance/service";
import { leaveSegments, segmentMinutes } from "./calculation";
import { leaveRequests } from "./tables";

export async function getSettlementLeaves(
  tx: Tx,
  employeeId: string,
  orgId: string,
  from: string,
  to: string,
) {
  return tx
    .select({
      date: leaveRequests.date,
      status: leaveRequests.status,
      segments: leaveRequests.segments,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.orgId, orgId),
        gte(leaveRequests.date, from),
        lte(leaveRequests.date, to),
        inArray(leaveRequests.status, ["APPROVED", "PENDING"]),
      ),
    );
}

export function reflectApprovedLeave(day: WorkDay, approved: LeaveSegment[]) {
  day.approvedAbsenceSegments = [];
  if (!day.planned || !approved.length) return;
  const planned = leaveSegments(day.plan, day.date, "00:00", "23:59", 0, 1);
  const segments = planned.flatMap((work) =>
    approved
      .map((leave) => ({
        start: Math.max(work.start, leave.start),
        end: Math.min(work.end, leave.end),
      }))
      .filter(({ start, end }) => start < end),
  );
  const minutes = segmentMinutes(segments);
  if (!minutes) return;
  day.approvedAbsenceSegments = segments.sort(
    (first, second) => first.start - second.start || first.end - second.end,
  );
  day.leaveMinutes = minutes;
  if (
    minutes === day.planned &&
    (day.status === "missing" || day.status === "planned")
  )
    day.status = "leave";
}
