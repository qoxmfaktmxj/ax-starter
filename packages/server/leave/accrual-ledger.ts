import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { LeaveAccrualLedgerEntry } from "../../contracts/leave-accrual-workspace";
import type { Tx } from "../attendance/service";
import {
  leaveAccrualReviews,
  leaveStatutoryAllocations as allocations,
  leaveStatutoryEntitlements as entitlements,
  leaveStatutoryManualMatches as manualMatches,
} from "./accrual-tables";
import { leaveGrants, leaveRequests } from "./tables";

export async function getStatutoryLots(
  tx: Tx,
  employeeId: string,
  policyCode: string,
  leaveOn: string,
  today: string,
) {
  const usage = tx
    .select({
      entitlementId: allocations.entitlementId,
      minutes: sql<number>`sum(${allocations.minutes})`
        .mapWith(Number)
        .as("statutory_reserved"),
    })
    .from(allocations)
    .innerJoin(leaveRequests, eq(leaveRequests.id, allocations.requestId))
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        inArray(leaveRequests.status, ["PENDING", "APPROVED"]),
      ),
    )
    .groupBy(allocations.entitlementId)
    .as("statutory_usage");
  const rows = await tx
    .select({
      id: entitlements.id,
      minutes: entitlements.minutes,
      offset: entitlements.manualOffsetMinutes,
      validThrough: entitlements.validThrough,
      reserved: sql<number>`coalesce(${usage.minutes}, 0)`.mapWith(Number),
    })
    .from(entitlements)
    .leftJoin(usage, eq(usage.entitlementId, entitlements.id))
    .where(
      and(
        eq(entitlements.employeeId, employeeId),
        eq(entitlements.policyCode, policyCode),
        lte(entitlements.validFrom, leaveOn),
        gte(entitlements.validThrough, leaveOn),
        gte(entitlements.validThrough, today),
      ),
    )
    .orderBy(
      asc(entitlements.validThrough),
      asc(entitlements.validFrom),
      asc(entitlements.id),
    );
  return rows.map(({ id, minutes, offset, validThrough, reserved: used }) => ({
    id,
    validThrough,
    available: Math.max(0, minutes - offset - used),
  }));
}

export async function statutoryTransfersFromLegacy(
  tx: Tx,
  employeeId: string,
  policyId: string,
) {
  const [row] = await tx
    .select({
      minutes:
        sql<number>`coalesce(sum(${manualMatches.transferredMinutes}), 0)`.mapWith(
          Number,
        ),
    })
    .from(manualMatches)
    .innerJoin(leaveGrants, eq(leaveGrants.id, manualMatches.grantId))
    .where(
      and(
        eq(leaveGrants.employeeId, employeeId),
        eq(leaveGrants.policyId, policyId),
      ),
    );
  return row.minutes;
}

export async function allocatedByLegacyPolicy(
  tx: Tx,
  employeeId: string,
  policyId: string,
) {
  const [row] = await tx
    .select({
      pending:
        sql<number>`coalesce(sum(${allocations.minutes}) filter (where ${leaveRequests.status} = 'PENDING'), 0)`.mapWith(
          Number,
        ),
      used: sql<number>`coalesce(sum(${allocations.minutes}) filter (where ${leaveRequests.status} = 'APPROVED'), 0)`.mapWith(
        Number,
      ),
    })
    .from(allocations)
    .innerJoin(leaveRequests, eq(leaveRequests.id, allocations.requestId))
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.policyId, policyId),
        inArray(leaveRequests.status, ["PENDING", "APPROVED"]),
      ),
    );
  return row;
}

export async function readStatutoryLedger(
  tx: Tx,
  employeeId: string,
  today: string,
): Promise<LeaveAccrualLedgerEntry[]> {
  const rows = await tx
    .select({
      entitlement: entitlements,
      snapshot: leaveAccrualReviews.snapshot,
    })
    .from(entitlements)
    .innerJoin(
      leaveAccrualReviews,
      eq(entitlements.reviewId, leaveAccrualReviews.id),
    )
    .where(eq(entitlements.employeeId, employeeId))
    .orderBy(desc(entitlements.validFrom), desc(entitlements.id));
  if (!rows.length) return [];
  const history = await tx
    .select({
      entitlementId: allocations.entitlementId,
      id: leaveRequests.id,
      date: leaveRequests.date,
      minutes: allocations.minutes,
      status: leaveRequests.status,
    })
    .from(allocations)
    .innerJoin(leaveRequests, eq(allocations.requestId, leaveRequests.id))
    .where(
      inArray(
        allocations.entitlementId,
        rows.map((row) => row.entitlement.id),
      ),
    )
    .orderBy(desc(leaveRequests.date), desc(leaveRequests.id));
  const requests = new Map<string, LeaveAccrualLedgerEntry["requests"]>();
  for (const { entitlementId, ...row } of history) {
    const list = requests.get(entitlementId) ?? [];
    list.push(row);
    requests.set(entitlementId, list);
  }
  return rows.map(({ entitlement, snapshot }) => {
    const {
      id,
      kind,
      policyCode,
      periodStart,
      periodEnd,
      validFrom,
      validThrough,
      minutes,
      manualOffsetMinutes,
      postedAt,
    } = entitlement;
    const related = requests.get(id) ?? [];
    const pending = related
      .filter((item) => item.status === "PENDING")
      .reduce((sum, item) => sum + item.minutes, 0);
    const used = related
      .filter((item) => item.status === "APPROVED")
      .reduce((sum, item) => sum + item.minutes, 0);
    const balance = Math.max(0, minutes - manualOffsetMinutes - pending - used);
    return {
      id,
      kind,
      policyCode,
      periodStart,
      periodEnd,
      validFrom,
      validThrough,
      days: snapshot.result.days,
      minutes,
      manualOffsetMinutes,
      manualTransferredMinutes:
        snapshot.manualTransfers?.reduce(
          (sum, item) => sum + item.transferredMinutes,
          0,
        ) ?? 0,
      pending,
      used,
      available: validFrom <= today && today <= validThrough ? balance : 0,
      expired: today > validThrough ? balance : 0,
      postedAt: postedAt.toISOString(),
      ruleVersion: snapshot.result.ruleVersion,
      requests: related,
    };
  });
}
