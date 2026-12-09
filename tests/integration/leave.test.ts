import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { leaveQuery, type LeaveCommand } from "../../packages/contracts/leave";
import { changeWork, readWork } from "../../packages/server/attendance/work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  commandResults,
  dayWorkClosures,
  dayWorkPlans,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  changeLeave,
  getLeaveOverview,
} from "../../packages/server/leave/service";
import {
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const orgId = randomUUID();
const otherOrgId = randomUUID();
const managerId = randomUUID();
const approverEmployeeId = randomUUID();
const applicantId = randomUUID();
const targetId = randomUUID();
const outsiderId = randomUUID();
const code = targetId.slice(0, 12);
const targetNo = code + "B";
const date = "2024-02-12";
const year = 2024;
const actorIds = [managerId, applicantId, outsiderId];

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: orgId, code: code + "A", name: "휴가 검증 조직" },
      { id: otherOrgId, code: code + "B", name: "별도 조직" },
    ]);
    await tx.insert(employees).values([
      {
        id: approverEmployeeId,
        orgId,
        employeeNo: code + "A",
        name: "가상 관리자",
        hireDate: "2020-01-01",
      },
      {
        id: targetId,
        orgId,
        employeeNo: targetNo,
        name: "가상 신청자",
        hireDate: "2020-01-01",
      },
    ]);
    await tx.insert(appUsers).values([
      {
        id: managerId,
        issuer: code,
        subject: "admin",
        employeeId: approverEmployeeId,
        orgId,
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: applicantId,
        issuer: code,
        subject: "member",
        employeeId: targetId,
        orgId,
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
      },
      {
        id: outsiderId,
        issuer: code,
        subject: "outsider",
        orgId: otherOrgId,
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(leaveRequests)
      .where(eq(leaveRequests.employeeId, targetId));
    await tx.delete(leaveGrants).where(eq(leaveGrants.employeeId, targetId));
    await tx
      .delete(leavePolicies)
      .where(eq(leavePolicies.code, code.toUpperCase()));
    await tx
      .delete(dayWorkClosures)
      .where(eq(dayWorkClosures.employeeId, targetId));
    await tx.delete(dayWorkPlans).where(eq(dayWorkPlans.employeeId, targetId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actorIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actorIds));
    await tx
      .delete(employees)
      .where(inArray(employees.id, [targetId, approverEmployeeId]));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrgId]));
  });
});

it("예약/승인/취소 잔액과 실제 마감 스냅샷을 함께 검증한다", async () => {
  const manager = await resolveActorContext(managerId);
  const applicant = await resolveActorContext(applicantId);
  const outsider = await resolveActorContext(outsiderId);
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: targetNo,
    plan: {
      from: date,
      to: date,
      weekdays: [1],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const { id: policyId } = await changeLeave(manager, {
    action: "createPolicy",
    requestId: randomUUID(),
    year,
    code: code.toUpperCase(),
    name: "검증 연차",
    unit: 30,
  });
  const grant: LeaveCommand = {
    action: "grant",
    requestId: randomUUID(),
    policyId,
    employeeId: targetId,
    minutes: 480,
  };
  await expect(changeLeave(outsider, grant)).rejects.toMatchObject({
    status: 403,
  });
  const granted = await changeLeave(manager, grant);
  await expect(changeLeave(manager, grant)).resolves.toEqual(granted);
  const overview = () =>
    getLeaveOverview(applicant, leaveQuery.parse({ year }));
  const balance = async () =>
    (await overview()).balances.find((entry) => entry.policyId === policyId);
  const request = {
    action: "request" as const,
    requestId: randomUUID(),
    policyId,
    date,
    start: "11:00",
    end: "14:00",
    reason: "가상 일정",
  };
  await expect(
    changeLeave(applicant, { ...request, start: "12:00", end: "13:00" }),
  ).rejects.toMatchObject({ status: 422 });
  const partial = await changeLeave(applicant, request);
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 120,
    used: 0,
    available: 360,
  });
  await expect(
    changeLeave(applicant, { ...request, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const decide = {
    action: "approve" as const,
    requestId: randomUUID(),
    leaveId: partial.id,
    rowVersion: 1,
  };
  await expect(changeLeave(applicant, decide)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeLeave(outsider, decide)).rejects.toMatchObject({
    status: 403,
  });
  await changeLeave(manager, decide);
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 120,
    available: 360,
  });
  await changeLeave(applicant, {
    ...decide,
    action: "cancel",
    requestId: randomUUID(),
    rowVersion: 2,
  });
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 0,
    available: 480,
  });

  const full = await changeLeave(applicant, {
    ...request,
    requestId: randomUUID(),
    start: "08:30",
    end: "18:15",
  });
  const pendingWork = await readWork(manager, targetNo, date);
  expect(pendingWork.canClose).toBe(false);
  const close = {
    type: "close",
    employeeNo: targetNo,
    month: date.slice(0, 7),
    version: pendingWork.version,
  };
  const approval = { ...decide, requestId: randomUUID(), leaveId: full.id };
  const [approved, prematureClose] = await Promise.allSettled([
    changeLeave(manager, approval),
    changeWork(manager, close),
  ]);
  expect(approved.status).toBe("fulfilled");
  expect(prematureClose.status).toBe("rejected");
  const ready = await readWork(manager, targetNo, date);
  expect(ready.month.find((day) => day.date === date)).toMatchObject({
    status: "leave",
    planned: 480,
    leaveMinutes: 480,
    workedMs: 0,
  });
  expect(ready.monthly).toEqual({
    planned: 480,
    leaveMinutes: 480,
    worked: 0,
    issues: 0,
  });
  expect(ready.canClose).toBe(true);
  await changeWork(manager, { ...close, version: ready.version });
  await expect(
    changeLeave(applicant, {
      action: "cancel",
      requestId: randomUUID(),
      leaveId: full.id,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 480,
    available: 0,
  });
  expect((await readWork(manager, targetNo, date)).monthly).toEqual(
    ready.monthly,
  );
});
