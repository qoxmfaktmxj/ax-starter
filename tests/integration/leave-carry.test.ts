import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { leaveQuery, type LeaveCommand } from "../../packages/contracts/leave";
import { changeWork } from "../../packages/server/attendance/work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkPlans,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  changeLeave,
  getLeaveOverview,
} from "../../packages/server/leave/service";
import {
  leaveCarryovers,
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const testClock = vi.hoisted(() => ({ date: "2026-01-15T09:00:00+09:00" }));
vi.mock("../../packages/server/attendance/service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../packages/server/attendance/service")
  >()),
  serverTime: async () => new Date(testClock.date),
}));

const orgId = randomUUID();
const adminId = randomUUID();
const adminEmployeeId = randomUUID();
const employeeId = randomUUID();
const memberId = randomUUID();
const code = employeeId.slice(0, 12).toUpperCase();
const employeeNo = code + "B";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: orgId, code, name: "이월 검증 조직" });
    await tx.insert(employees).values([
      {
        id: adminEmployeeId,
        employeeNo: code + "A",
        name: "가상 관리자",
        orgId,
        hireDate: "2020-01-01",
      },
      {
        id: employeeId,
        employeeNo,
        name: "가상 직원",
        orgId,
        hireDate: "2020-01-01",
      },
    ]);
    await tx.insert(appUsers).values([
      {
        id: adminId,
        issuer: code,
        subject: "admin",
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
        orgId,
        employeeId: adminEmployeeId,
      },
      {
        id: memberId,
        issuer: code,
        subject: "member",
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        orgId,
        employeeId,
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(leaveRequests)
      .where(eq(leaveRequests.employeeId, employeeId));
    await tx
      .delete(leaveCarryovers)
      .where(eq(leaveCarryovers.employeeId, employeeId));
    await tx.delete(leaveGrants).where(eq(leaveGrants.employeeId, employeeId));
    await tx.delete(leavePolicies).where(eq(leavePolicies.code, code));
    await tx
      .delete(dayWorkPlans)
      .where(eq(dayWorkPlans.employeeId, employeeId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, [adminId, memberId]));
    await tx.delete(appUsers).where(inArray(appUsers.id, [adminId, memberId]));
    await tx.delete(employees).where(eq(employees.orgId, orgId));
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
});

it("이월을 한 번만 처리하고 예약, 사용, 만료를 원본과 대상 정책에서 대사한다", async () => {
  const admin = await resolveActorContext(adminId);
  const employee = await resolveActorContext(memberId);
  await changeWork(admin, {
    type: "assign",
    id: randomUUID(),
    employeeNo,
    plan: {
      from: "2025-12-01",
      to: "2026-02-28",
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const policy = {
    action: "createPolicy" as const,
    code,
    name: "가상 이월 연차",
    unit: 30,
  };
  const source = await changeLeave(admin, {
    ...policy,
    requestId: randomUUID(),
    year: 2025,
  });
  const target = await changeLeave(admin, {
    ...policy,
    requestId: randomUUID(),
    year: 2026,
  });
  const grant = { action: "grant" as const, employeeId };
  await changeLeave(admin, {
    ...grant,
    requestId: randomUUID(),
    policyId: source.id,
    minutes: 600,
  });
  await changeLeave(admin, {
    ...grant,
    requestId: randomUUID(),
    policyId: target.id,
    minutes: 30,
  });

  const request = (policyId: string, date: string) =>
    changeLeave(employee, {
      action: "request",
      requestId: randomUUID(),
      policyId,
      date,
      start: "09:00",
      end: "10:00",
      reason: "검증 일정",
    });
  const [oldUsed] = await Promise.all([
    request(source.id, "2025-12-02"),
    request(source.id, "2025-12-03"),
  ]);
  await changeLeave(admin, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: oldUsed.id,
    rowVersion: 1,
  });

  const carry = {
    action: "carry",
    requestId: randomUUID(),
    employeeId,
    sourcePolicyId: source.id,
    targetPolicyId: target.id,
    minutes: 240,
    limitMinutes: 300,
    validThrough: "2026-01-31",
  } satisfies LeaveCommand;
  const overview = (year: number) =>
    getLeaveOverview(employee, leaveQuery.parse({ year }));
  const balance = async (year: number, policyId: string) =>
    (await overview(year)).balances.find((row) => row.policyId === policyId);
  const options = await getLeaveOverview(
    admin,
    leaveQuery.parse({ view: "manage", employeeId, year: 2026 }),
  );
  expect(options.carryOptions).toEqual([
    expect.objectContaining({
      source: expect.objectContaining({
        available: 480,
        regularAvailable: 480,
        pending: 60,
        used: 60,
      }),
      targetPolicy: expect.objectContaining({ id: target.id }),
    }),
  ]);
  await expect(changeLeave(employee, carry)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    changeLeave(admin, { ...carry, minutes: 301 }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeLeave(admin, { ...carry, minutes: 481, limitMinutes: 500 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeLeave(admin, { ...carry, validThrough: "2026-01-14" }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeLeave(admin, { ...carry, targetPolicyId: source.id }),
  ).rejects.toMatchObject({ status: 422 });

  const competing = { ...carry, requestId: randomUUID() };
  const results = await Promise.allSettled([
    changeLeave(admin, carry),
    changeLeave(admin, competing),
  ]);
  const winner = results.findIndex((result) => result.status === "fulfilled");
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results[1 - winner]).toMatchObject({
    status: "rejected",
    reason: { status: 409 },
  });
  const transfer = await changeLeave(admin, winner === 0 ? carry : competing);
  expect(results[winner]).toMatchObject({ value: transfer });
  const originYear = await overview(2025);
  const destinationYear = await overview(2026);
  const displayedTransfer = expect.objectContaining({
    id: transfer.id,
    code,
    sourceYear: 2025,
    targetYear: 2026,
    minutes: 240,
    limitMinutes: 300,
    validThrough: "2026-01-31",
  });
  expect(originYear.carryHistory).toEqual([displayedTransfer]);
  expect(destinationYear.carryHistory).toEqual([displayedTransfer]);
  const narrowed = { ...admin, permissions: new Set(admin.permissions) };
  narrowed.permissions.delete("leave.manage");
  await expect(
    changeLeave(narrowed, winner === 0 ? carry : competing),
  ).rejects.toMatchObject({ status: 403 });
  await expect(balance(2025, source.id)).resolves.toMatchObject({
    granted: 600,
    pending: 60,
    used: 60,
    carriedOut: 240,
    available: 240,
  });
  await expect(balance(2026, target.id)).resolves.toMatchObject({
    granted: 30,
    carriedIn: 240,
    carryValidThrough: "2026-01-31",
    available: 270,
  });
  const [row] = await db
    .select()
    .from(leaveCarryovers)
    .where(eq(leaveCarryovers.id, transfer.id));
  expect(row).toMatchObject({
    employeeId,
    sourcePolicyId: source.id,
    targetPolicyId: target.id,
    minutes: 240,
    limitMinutes: 300,
    actorId: adminId,
  });

  await expect(request(target.id, "2026-02-01")).rejects.toMatchObject({
    status: 409,
  });
  const beforeExpiry = await request(target.id, "2026-01-20");
  const held = await request(target.id, "2026-01-21");
  await changeLeave(admin, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: beforeExpiry.id,
    rowVersion: 1,
  });
  await expect(balance(2026, target.id)).resolves.toMatchObject({
    carryPending: 60,
    carryUsed: 60,
    available: 150,
  });

  testClock.date = "2026-02-01T09:00:00+09:00";
  await expect(balance(2026, target.id)).resolves.toMatchObject({
    carryExpired: 120,
    carryPending: 60,
    carryUsed: 60,
    available: 30,
  });
  await expect(request(target.id, "2026-01-22")).rejects.toMatchObject({
    status: 409,
  });
  await changeLeave(employee, {
    action: "cancel",
    requestId: randomUUID(),
    leaveId: held.id,
    rowVersion: 1,
  });
  await expect(balance(2026, target.id)).resolves.toMatchObject({
    carryExpired: 180,
    carryPending: 0,
    carryUsed: 60,
    available: 30,
  });

  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, adminId),
        eq(auditEvents.action, "leave.carry"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audit).toHaveLength(1);
  expect(audit[0].subjectIds).toEqual([
    employeeId,
    source.id,
    target.id,
    transfer.id,
  ]);
});
