import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seoulDate } from "../../packages/core/attendance";
import { shiftDay } from "../../packages/core/day-work";
import { deriveLeaveAccrualWindow } from "../../packages/core/leave-accrual";
import { changeWork } from "../../packages/server/attendance/work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  dayWorkPlans,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  applyLeaveAccrual,
  readLeaveAccrual,
  reviewLeaveAccrual,
} from "../../packages/server/leave/accrual";
import { readStatutoryLedger } from "../../packages/server/leave/accrual-ledger";
import {
  leaveAccrualReviews,
  leaveStatutoryAllocations,
  leaveStatutoryEntitlements,
  leaveStatutoryManualMatches,
} from "../../packages/server/leave/accrual-tables";
import {
  changeLeave,
  getLeaveOverview,
} from "../../packages/server/leave/service";
import {
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const otherHrId = randomUUID();
const managerId = randomUUID();
const employeeId = randomUUID();
const otherEmployeeId = randomUUID();
const closedEmployeeId = randomUUID();
const orgId = randomUUID();
const foreignOrgId = randomUUID();
const accountIds = [otherHrId, managerId, employeeId, otherEmployeeId];
const employeeIds = [managerId, employeeId, otherEmployeeId, closedEmployeeId];
const policyCode = "STAT-" + randomUUID().slice(0, 8).toUpperCase();
const today = seoulDate(new Date());
const grantDate = new Date(today + "T00:00:00Z");
if (grantDate.getUTCDate() < 7)
  grantDate.setUTCMonth(grantDate.getUTCMonth() - 1, 7);
else grantDate.setUTCDate(7);
const validFrom = grantDate.toISOString().slice(0, 10);
const year = Number(validFrom.slice(0, 4));
const hire = new Date(grantDate);
hire.setUTCMonth(hire.getUTCMonth() - 1);
const hireDate = hire.toISOString().slice(0, 10);
const window = deriveLeaveAccrualWindow(hireDate, "FIRST_YEAR_MONTHLY", 1)!;
const employeeNo = (id: string) => id.slice(0, 18);
const selectionQuery = (id: string, policyId: string) =>
  new URLSearchParams({
    view: "manage",
    employeeId: id,
    policyId,
    kind: "FIRST_YEAR_MONTHLY",
    cycle: "1",
  });
const selfQuery = new URLSearchParams({ view: "self" });
let policyId: string;

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgId, foreignOrgId].map((id) => ({
        id,
        code: id.slice(0, 20),
        name: "연차 검사 조직",
      })),
    );
    for (const id of employeeIds) {
      const org = id === otherEmployeeId ? foreignOrgId : orgId;
      await tx.insert(employees).values({
        id,
        orgId: org,
        employeeNo: employeeNo(id),
        name: "연차 검사 사원",
        hireDate,
      });
      if (id !== closedEmployeeId)
        await tx.insert(appUsers).values({
          id,
          employeeId: id,
          orgId: org,
          issuer: "statutory-leave-test",
          subject: id,
          roleCode: id === managerId ? "ORG_MANAGER" : "PURCHASE_REQUESTER",
          dataScope: id === managerId ? "ORG" : "SELF",
        });
    }
    await tx.insert(appUsers).values({
      id: otherHrId,
      issuer: "statutory-leave-test",
      subject: otherHrId,
      roleCode: "HR_ADMIN",
      dataScope: "ALL",
    });
    const [policy] = await tx
      .insert(leavePolicies)
      .values({ code: policyCode, year, name: "합성 법정 연차", unit: 30 })
      .returning();
    policyId = policy.id;
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const ids = await tx
      .select({ id: leaveStatutoryEntitlements.id })
      .from(leaveStatutoryEntitlements)
      .where(inArray(leaveStatutoryEntitlements.employeeId, employeeIds));
    await tx.delete(leaveStatutoryAllocations).where(
      inArray(
        leaveStatutoryAllocations.entitlementId,
        ids.map((item) => item.id),
      ),
    );
    await tx.delete(leaveStatutoryManualMatches).where(
      inArray(
        leaveStatutoryManualMatches.entitlementId,
        ids.map((item) => item.id),
      ),
    );
    await tx
      .delete(leaveStatutoryEntitlements)
      .where(inArray(leaveStatutoryEntitlements.employeeId, employeeIds));
    await tx
      .delete(leaveAccrualReviews)
      .where(inArray(leaveAccrualReviews.employeeId, employeeIds));
    await tx
      .delete(leaveRequests)
      .where(inArray(leaveRequests.employeeId, employeeIds));
    await tx
      .delete(leaveGrants)
      .where(inArray(leaveGrants.employeeId, employeeIds));
    await tx.delete(leavePolicies).where(eq(leavePolicies.code, policyCode));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, employeeIds));
    await tx
      .delete(dayWorkPlans)
      .where(inArray(dayWorkPlans.employeeId, employeeIds));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accountIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, accountIds));
    await tx.delete(employees).where(inArray(employees.id, employeeIds));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, foreignOrgId]));
  });
});

function evidence(id: string, version: string, manualGrantId?: string) {
  return {
    requestId: randomUUID(),
    employeeId: id,
    policyId,
    version,
    kind: "FIRST_YEAR_MONTHLY",
    cycle: 1,
    eligibility: "APPLICABLE",
    employmentEvidence: "합성 취업/사업장 근로 기준",
    schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
    attendance: {
      reference: "합성 출근 원장",
      months: window.assessmentMonths.map((period) => ({
        ...period,
        scheduledDays: 20,
        attendedDays: 20,
        deemedDays: 0,
        confirmedAbsentDays: 0,
        unconfirmedDays: 0,
      })),
    },
    manualDecision: manualGrantId ? "MATCHED" : "NO_OVERLAP",
    manualMatches: manualGrantId
      ? [{ grantId: manualGrantId, minutes: 60 }]
      : [],
    note: "합성 산정 및 과거 수동 권리 대사 근거",
  };
}

it("검토 근거 변동과 중복을 막고 유효기간 안의 새 권리를 기존 신청, 반려, 사용에 연결한다", async () => {
  const hr = await resolveActorContext(hrId);
  const otherHr = await resolveActorContext(otherHrId);
  const manager = await resolveActorContext(managerId);
  const employee = await resolveActorContext(employeeId);
  const outsider = await resolveActorContext(otherEmployeeId);
  const manual = await changeLeave(hr, {
    action: "grant",
    requestId: randomUUID(),
    employeeId,
    policyId,
    minutes: 60,
  });
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: employeeNo(employeeId),
    plan: {
      from: validFrom,
      to: validFrom,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const historical = await changeLeave(employee, {
    action: "request",
    requestId: randomUUID(),
    policyId,
    date: validFrom,
    start: "09:00",
    end: "10:00",
    reason: "수동 부여로 이미 예약된 신청",
  });
  const preview = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  expect(preview.requiresHrAttendance).toBe(true);
  expect(preview.manualGrants).toContainEqual(
    expect.objectContaining({ grantId: manual.id, unmatchedMinutes: 60 }),
  );
  const pendingInput = evidence(employeeId, preview.version, manual.id);
  await expect(
    readLeaveAccrual(manager, selectionQuery(employeeId, policyId)),
  ).rejects.toMatchObject({ status: 403 });
  await expect(reviewLeaveAccrual(manager, pendingInput)).rejects.toMatchObject(
    {
      status: 403,
    },
  );
  await expect(
    reviewLeaveAccrual(employee, pendingInput),
  ).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    reviewLeaveAccrual(hr, {
      ...pendingInput,
      manualMatches: [{ grantId: manual.id, minutes: 61 }],
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(reviewLeaveAccrual(hr, pendingInput)).rejects.toMatchObject({
    status: 409,
    code: "LEAVE_CONFLICT",
  });
  await changeLeave(manager, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: historical.id,
    rowVersion: 1,
  });
  const resolved = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  const input = evidence(employeeId, resolved.version, manual.id);
  const reviewed = await reviewLeaveAccrual(hr, input);
  expect(reviewed.result).toMatchObject({
    status: "ELIGIBLE",
    days: 1,
    minutes: 480,
  });
  expect(await reviewLeaveAccrual(hr, input)).toEqual(reviewed);
  const unchanged = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  expect(unchanged.review).toMatchObject({
    id: reviewed.id,
    canApply: true,
    manualOffsetMinutes: 60,
    manualTransferredMinutes: 0,
    attendanceSources: [{ source: "HR" }],
  });

  const unused = await changeLeave(hr, {
    action: "grant",
    requestId: randomUUID(),
    employeeId,
    policyId,
    minutes: 30,
  });
  await expect(
    applyLeaveAccrual(hr, {
      requestId: randomUUID(),
      reviewId: reviewed.id,
      version: reviewed.version,
    }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  const now = (await readLeaveAccrual(hr, selectionQuery(employeeId, policyId)))
    .preview!;
  const fresh = await reviewLeaveAccrual(hr, {
    ...evidence(employeeId, now.version, manual.id),
    manualMatches: [
      { grantId: manual.id, minutes: 60 },
      { grantId: unused.id, minutes: 30 },
    ],
  });
  const apply = {
    requestId: randomUUID(),
    reviewId: fresh.id,
    version: fresh.version,
  };
  const alternate = { ...apply, requestId: randomUUID() };
  const results = await Promise.allSettled([
    applyLeaveAccrual(hr, apply),
    applyLeaveAccrual(otherHr, alternate),
  ]);
  const winners = results.filter((row) => row.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const right = winners[0].value;
  expect(
    await (results[0].status === "fulfilled"
      ? applyLeaveAccrual(hr, apply)
      : applyLeaveAccrual(otherHr, alternate)),
  ).toEqual(right);
  await expect(applyLeaveAccrual(employee, apply)).rejects.toMatchObject({
    status: 403,
  });

  const foreignView = await readLeaveAccrual(
    outsider,
    new URLSearchParams({ view: "self", employeeId }),
  );
  expect(foreignView.employee?.id).toBe(otherEmployeeId);
  expect(foreignView.ledger).toEqual([]);
  const leaveDate = window.validThrough;
  const futureYear = Number(leaveDate.slice(0, 4));
  const [destination] = await db
    .select()
    .from(leavePolicies)
    .where(
      and(
        eq(leavePolicies.year, futureYear),
        eq(leavePolicies.code, policyCode),
      ),
    );
  const beyond = shiftDay(leaveDate, 1);
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: employeeNo(employeeId),
    plan: {
      from: shiftDay(leaveDate, -1),
      to: beyond,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  if (beyond.slice(0, 4) === leaveDate.slice(0, 4)) {
    await expect(
      changeLeave(employee, {
        action: "request",
        requestId: randomUUID(),
        policyId: destination.id,
        date: beyond,
        start: "13:00",
        end: "18:00",
        reason: "기간 만료 확인",
      }),
    ).rejects.toMatchObject({ status: 409 });
  }

  const request = {
    action: "request" as const,
    policyId: destination.id,
    date: leaveDate,
    start: "13:00",
    end: "18:00",
    reason: "합성 유효기간 연차 신청",
  };
  const application = await changeLeave(employee, {
    ...request,
    requestId: randomUUID(),
  });
  expect((await readLeaveAccrual(employee, selfQuery)).ledger).toContainEqual(
    expect.objectContaining({
      id: right.id,
      minutes: 480,
      manualOffsetMinutes: 60,
      manualTransferredMinutes: 30,
      pending: 300,
      available: 120,
    }),
  );
  const reserveBalance = await getLeaveOverview(employee, {
    view: "self",
    year: futureYear,
    employee: "",
  });
  expect(
    reserveBalance.balances.find(
      (balance) => balance.policyId === destination.id,
    ),
  ).toMatchObject({
    pending: 300,
    used: futureYear === year ? 60 : 0,
    statutoryPending: 300,
    regularAvailable: 0,
  });
  const extra = {
    ...request,
    date: shiftDay(leaveDate, -1),
    start: "09:00",
    end: "14:00",
  };
  if (extra.date.startsWith(String(futureYear)))
    await expect(
      changeLeave(employee, {
        ...extra,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "신청 가능한 휴가 잔액이 부족합니다.",
    });
  await changeLeave(manager, {
    action: "reject",
    requestId: randomUUID(),
    leaveId: application.id,
    rowVersion: 1,
  });
  expect((await readLeaveAccrual(employee, selfQuery)).ledger[0]).toMatchObject(
    { pending: 0, available: 420 },
  );
  const repeated = await changeLeave(employee, {
    ...request,
    requestId: randomUUID(),
  });
  await changeLeave(manager, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: repeated.id,
    rowVersion: 1,
  });
  if (extra.date.startsWith(String(futureYear)))
    await expect(
      changeLeave(employee, {
        ...extra,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "신청 가능한 휴가 잔액이 부족합니다.",
    });
  const expiry = await db.transaction((tx) =>
    readStatutoryLedger(tx, employeeId, beyond),
  );
  expect(expiry[0]).toMatchObject({
    available: 0,
    expired: 120,
    used: 300,
    pending: 0,
  });
  expect(expiry[0].requests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: application.id,
        status: "REJECTED",
        minutes: 300,
      }),
      expect.objectContaining({
        id: repeated.id,
        status: "APPROVED",
        minutes: 300,
      }),
    ]),
  );
  const [original] = await db
    .select()
    .from(leaveRequests)
    .where(eq(leaveRequests.id, historical.id));
  expect(original).toMatchObject({ policyId, minutes: 60, status: "APPROVED" });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "leave.statutory.apply"),
        eq(auditEvents.outcome, "SUCCESS"),
        inArray(auditEvents.correlationId, [
          hr.correlationId,
          otherHr.correlationId,
        ]),
      ),
    );
  expect(audits).toHaveLength(1);
});

it("마감 근태는 서버에서 읽고 HR 입력이 이미 확정된 소정근로일을 덮어쓸 수 없다", async () => {
  const hr = await resolveActorContext(hrId);
  const daysByMonth = new Map<
    string,
    (typeof dayWorkClosures.$inferSelect)["days"]
  >();
  for (
    let date = window.periodStart;
    date <= window.periodEnd;
    date = shiftDay(date, 1)
  ) {
    const weekday = new Date(date + "T00:00:00Z").getUTCDay();
    const scheduled = weekday > 0 && weekday < 6;
    const month = date.slice(0, 7);
    const days = daysByMonth.get(month) ?? [];
    days.push({
      date,
      plan: null,
      scheduled,
      planned: scheduled ? 480 : 0,
      workedMs: scheduled ? 480 * 60_000 : 0,
      first: null,
      last: null,
      status: scheduled ? "complete" : "rest",
      events: [],
    });
    daysByMonth.set(month, days);
  }
  for (const [month, days] of daysByMonth) {
    await db.insert(dayWorkClosures).values({
      orgId,
      employeeId: closedEmployeeId,
      month,
      days,
      version: randomUUID().replaceAll("-", "").repeat(2),
      closedBy: hrId,
    });
  }
  const source = (
    await readLeaveAccrual(hr, selectionQuery(closedEmployeeId, policyId))
  ).preview!;
  expect(source.requiresHrAttendance).toBe(false);
  expect(source.months[0]).toMatchObject({
    scheduledDays: expect.any(Number),
    unconfirmedDays: 0,
  });
  const review = evidence(closedEmployeeId, source.version);
  await expect(
    reviewLeaveAccrual(hr, {
      ...review,
      attendance: {
        reference: "다른 합계",
        months: [
          {
            ...source.months[0],
            scheduledDays: source.months[0].scheduledDays - 1,
            attendedDays: source.months[0].attendedDays - 1,
          },
        ],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const result = await reviewLeaveAccrual(hr, {
    ...review,
    attendance: undefined,
  });
  expect(result.result).toMatchObject({
    status: "ELIGIBLE",
    scheduledDays: source.months[0].scheduledDays,
  });
  const saved = (
    await readLeaveAccrual(hr, selectionQuery(closedEmployeeId, policyId))
  ).preview!.review!;
  expect(saved.attendanceSources).toEqual([
    expect.objectContaining({
      source: "MONTH_CLOSURE",
      closureVersions: expect.any(Array),
    }),
  ]);
});
