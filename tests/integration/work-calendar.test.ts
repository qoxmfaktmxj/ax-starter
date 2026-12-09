import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  readWorkCalendar,
  saveWorkCalendar,
} from "../../packages/server/attendance/calendar";
import { workCalendarDays } from "../../packages/server/attendance/calendar-tables";
import { changeWork, readWork } from "../../packages/server/attendance/work";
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
import { changeLeave } from "../../packages/server/leave/service";
import {
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const orgId = randomUUID();
const otherOrg = randomUUID();
const manager = randomUUID();
const admin = randomUUID();
const staff = randomUUID();
const outside = randomUUID();
const actors = [manager, admin, staff, outside];
const employeeNo = (id: string) => id.slice(0, 16);
const policyCode = staff.slice(0, 8).toUpperCase();
const monday = "2024-02-12";
const thursday = "2024-02-15";
const saturday = "2024-02-17";
const sunday = "2024-02-18";
const month = "2024-02";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgId, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "가상 달력 조직",
      })),
    );
    await tx.insert(employees).values(
      actors.map((id) => ({
        id,
        orgId: id === outside ? otherOrg : orgId,
        name: "가상 사원",
        employeeNo: employeeNo(id),
        hireDate: "2020-01-01",
      })),
    );
    await tx.insert(appUsers).values(
      actors.map((id) => ({
        id,
        issuer: orgId,
        subject: id,
        employeeId: id,
        orgId: id === outside ? otherOrg : orgId,
        roleCode:
          id === admin
            ? "HR_ADMIN"
            : id === staff
              ? "PURCHASE_REQUESTER"
              : "ORG_MANAGER",
        dataScope: id === admin ? "ALL" : id === staff ? "SELF" : "ORG",
      })),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx.delete(leaveRequests).where(eq(leaveRequests.employeeId, staff));
    await tx.delete(leaveGrants).where(eq(leaveGrants.employeeId, staff));
    await tx.delete(leavePolicies).where(eq(leavePolicies.code, policyCode));
    await tx.delete(dayWorkClosures).where(eq(dayWorkClosures.orgId, orgId));
    await tx.delete(dayWorkPlans).where(eq(dayWorkPlans.orgId, orgId));
    await tx.delete(workCalendarDays).where(eq(workCalendarDays.orgId, orgId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await tx.delete(employees).where(inArray(employees.id, actors));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

it("조직 휴무와 대체 근무를 주간/마감과 분 단위 휴가에 같은 기준으로 적용한다", async () => {
  const leader = await resolveActorContext(manager);
  const owner = await resolveActorContext(admin);
  const employee = await resolveActorContext(staff);
  const foreign = await resolveActorContext(outside);
  await changeWork(leader, {
    type: "assign",
    id: randomUUID(),
    employeeNo: employeeNo(staff),
    plan: {
      from: monday,
      to: saturday,
      weekdays: [1],
      daysOff: [thursday],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const baseline = await readWork(employee, null, monday);
  expect(baseline.week[0].planned).toBe(480);
  expect(baseline.week[5].planned).toBe(0);
  const holiday = {
    orgId,
    date: monday,
    kind: "HOLIDAY",
    name: "가상 창립 휴무",
    requestId: randomUUID(),
  };
  await expect(
    readWorkCalendar(employee, { orgId, month }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    readWorkCalendar(foreign, { orgId, month }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(saveWorkCalendar(foreign, holiday)).rejects.toMatchObject({
    status: 404,
  });
  const original = await saveWorkCalendar(leader, holiday);
  expect(await saveWorkCalendar(leader, holiday)).toEqual(original);
  await expect(
    saveWorkCalendar(leader, { ...holiday, name: "다른 휴무" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  const edit = {
    ...holiday,
    rowVersion: 1,
    name: "가상 창립 휴무일",
    requestId: randomUUID(),
  };
  const edits = await Promise.allSettled([
    saveWorkCalendar(leader, edit),
    saveWorkCalendar(owner, { ...edit, requestId: randomUUID() }),
  ]);
  expect(edits.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
  expect(edits.find((entry) => entry.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  for (const date of [thursday, saturday, sunday]) {
    await saveWorkCalendar(leader, {
      ...holiday,
      date,
      kind: "WORKDAY",
      name: "가상 대체 근무일",
      requestId: randomUUID(),
    });
  }
  const next = await readWork(leader, employeeNo(staff), monday);
  expect(next.week[0]).toMatchObject({
    scheduled: false,
    planned: 0,
    status: "rest",
    calendar: { kind: "HOLIDAY", name: edit.name },
  });
  expect(next.week[3]).toMatchObject({
    scheduled: false,
    planned: 0,
    status: "rest",
  });
  expect(next.week[5]).toMatchObject({
    scheduled: true,
    planned: 480,
    status: "missing",
  });
  expect(next.week[6]).toMatchObject({
    scheduled: false,
    planned: 0,
    status: "unassigned",
  });
  expect((await readWork(employee, null, monday)).week).toEqual(next.week);
  const { id: policyId } = await changeLeave(owner, {
    action: "createPolicy",
    requestId: randomUUID(),
    year: 2024,
    code: policyCode,
    name: "가상 휴가",
    unit: 30,
  });
  await changeLeave(owner, {
    action: "grant",
    requestId: randomUUID(),
    policyId,
    employeeId: staff,
    minutes: 480,
  });
  const request = {
    action: "request" as const,
    requestId: randomUUID(),
    policyId,
    date: saturday,
    start: "11:30",
    end: "13:30",
    reason: "가상 개인 휴가",
  };
  await expect(
    changeLeave(employee, { ...request, date: monday }),
  ).rejects.toMatchObject({ status: 422 });
  const partial = await changeLeave(employee, request);
  const [stored] = await db
    .select()
    .from(leaveRequests)
    .where(eq(leaveRequests.id, partial.id));
  expect(stored.minutes).toBe(60);
  const reversal = {
    ...holiday,
    date: saturday,
    rowVersion: 1,
    requestId: randomUUID(),
  };
  await expect(saveWorkCalendar(leader, reversal)).rejects.toMatchObject({
    status: 409,
    message: "신청 또는 승인된 휴가가 있는 날짜의 달력은 바꿀 수 없습니다.",
  });
  await changeLeave(employee, {
    action: "cancel",
    requestId: randomUUID(),
    leaveId: partial.id,
    rowVersion: 1,
  });
  const full = await changeLeave(employee, {
    ...request,
    requestId: randomUUID(),
    start: "09:00",
    end: "18:00",
  });
  await changeLeave(owner, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: full.id,
    rowVersion: 1,
  });
  const ready = await readWork(leader, employeeNo(staff), monday);
  expect(ready.weekly).toEqual({
    planned: 480,
    worked: 0,
    issues: 0,
    leaveMinutes: 480,
  });
  expect(ready.canClose).toBe(true);
  await changeWork(leader, {
    type: "close",
    employeeNo: employeeNo(staff),
    month,
    version: ready.version,
  });
  await expect(
    saveWorkCalendar(leader, {
      ...reversal,
      date: thursday,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({
    status: 409,
    message: "이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다.",
  });
  expect((await readWorkCalendar(leader, { orgId, month })).closed).toBe(true);
  const closed = await readWork(employee, null, monday);
  expect(closed.month).toEqual(ready.month);
  expect(closed.version).toBe(ready.version);
  const audits = await db
    .select()
    .from(auditEvents)
    .where(inArray(auditEvents.actorId, [manager, admin]));
  expect(
    audits.filter(
      (row) =>
        row.action === "attendance.calendar.save" && row.outcome === "SUCCESS",
    ),
  ).toHaveLength(5);
});
