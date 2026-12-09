import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { retirementCommand } from "../../packages/contracts/retirement";
import { changeWork, readWork } from "../../packages/server/attendance/work";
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
  getEmployee,
  queryEmployees,
  saveBatch,
} from "../../packages/server/employees/service";
import {
  changeRetirement,
  getRetirement,
} from "../../packages/server/retirement/service";
import {
  retirementCases,
  retirementItems,
} from "../../packages/server/retirement/tables";

const orgId = randomUUID();
const managerId = randomUUID();
const adminEmployeeId = randomUUID();
const targetId = randomUUID();
const memberId = randomUUID();
const altId = randomUUID();
const code = orgId.slice(0, 12).toUpperCase();
const employeeNo = code + "B";
const actorIds = [managerId, memberId, altId];
const retireDate = "2024-02-13";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: orgId, code, name: "가상 퇴직 조직" });
    await tx.insert(employees).values([
      {
        id: adminEmployeeId,
        employeeNo: code + "A",
        name: "가상 관리자",
        orgId,
        hireDate: "2020-01-01",
      },
      {
        id: targetId,
        employeeNo,
        name: "가상 퇴직 대상",
        orgId,
        hireDate: "2020-01-01",
      },
    ]);
    await tx.insert(appUsers).values([
      {
        id: managerId,
        subject: "admin",
        issuer: code,
        orgId,
        employeeId: adminEmployeeId,
        dataScope: "ALL",
        roleCode: "HR_ADMIN",
      },
      {
        id: memberId,
        subject: "member",
        issuer: code,
        orgId,
        employeeId: targetId,
        dataScope: "ORG",
        roleCode: "ORG_MANAGER",
      },
      {
        id: altId,
        subject: "alternate",
        issuer: code + "-second",
        orgId,
        employeeId: targetId,
        dataScope: "ORG",
        roleCode: "ORG_MANAGER",
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(retirementCases)
      .where(inArray(retirementCases.employeeId, [targetId, adminEmployeeId]));
    await tx.delete(retirementItems).where(eq(retirementItems.code, code));
    await tx.delete(dayWorkPlans).where(eq(dayWorkPlans.employeeId, targetId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actorIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actorIds));
    await tx
      .update(organizations)
      .set({ managerEmployeeId: null })
      .where(eq(organizations.id, orgId));
    await tx.delete(employees).where(eq(employees.orgId, orgId));
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
});

it("필수 체크, 책임자 재지정과 본인 보호를 적용하고 원장 및 계정을 함께 확정한다", async () => {
  const admin = await resolveActorContext(managerId);
  const member = await resolveActorContext(memberId);
  const send = (action: Record<string, unknown>) =>
    changeRetirement(
      admin,
      retirementCommand.parse({ requestId: randomUUID(), ...action }),
    );
  await expect(
    getRetirement(member, { employee: "", page: 1 }),
  ).rejects.toMatchObject({ status: 403 });
  const { id: itemId } = await send({
    action: "createItem",
    code,
    title: "지급 자산 회수",
    required: true,
  });
  await changeWork(admin, {
    type: "assign",
    id: randomUUID(),
    employeeNo,
    plan: {
      from: "2024-02-12",
      to: "2024-02-16",
      weekdays: [1, 2, 3, 4, 5],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const { id: caseId } = await send({
    action: "createCase",
    employeeId: targetId,
    date: retireDate,
    reason: "가상 퇴직",
  });
  await expect(
    send({
      action: "createCase",
      employeeId: targetId,
      date: retireDate,
      reason: "중복",
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    send({ action: "confirm", caseId, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });

  async function complete(caseId: string) {
    const entry = await getRetirement(admin, { employee: "", caseId, page: 1 });
    let rowVersion = entry.selected!.rowVersion;
    for (const item of entry.selected!.items.filter((row) => row.required)) {
      await send({
        action: "checkItem",
        caseId,
        itemId: item.id,
        rowVersion,
        checked: true,
      });
      rowVersion += 1;
    }
    return rowVersion;
  }

  const rowVersion = await complete(caseId);
  await db
    .update(organizations)
    .set({ managerEmployeeId: targetId })
    .where(eq(organizations.id, orgId));
  await expect(
    send({ action: "confirm", caseId, rowVersion }),
  ).rejects.toMatchObject({
    status: 409,
    message: "조직 책임자를 먼저 재배정하거나 해제하세요.",
  });
  await db
    .update(organizations)
    .set({ managerEmployeeId: null })
    .where(eq(organizations.id, orgId));
  const selfCase = await send({
    action: "createCase",
    employeeId: adminEmployeeId,
    date: retireDate,
    reason: "자기 계정 검사",
  });
  const selfVersion = await complete(selfCase.id);
  await expect(
    send({ action: "confirm", caseId: selfCase.id, rowVersion: selfVersion }),
  ).rejects.toMatchObject({
    status: 409,
    message: "퇴직을 확정하는 본인 계정은 비활성화할 수 없습니다.",
  });
  await send({
    action: "cancel",
    caseId: selfCase.id,
    rowVersion: selfVersion,
  });

  const command = retirementCommand.parse({
    action: "confirm",
    requestId: randomUUID(),
    caseId,
    rowVersion,
  });
  await expect(changeRetirement(admin, command)).resolves.toEqual({
    id: caseId,
  });
  await expect(changeRetirement(admin, command)).resolves.toEqual({
    id: caseId,
  });
  await expect(resolveActorContext(memberId)).rejects.toMatchObject({
    status: 403,
  });
  await expect(resolveActorContext(altId)).rejects.toMatchObject({
    status: 403,
  });
  const linked = await db
    .select()
    .from(appUsers)
    .where(eq(appUsers.employeeId, targetId));
  expect(
    linked.map(({ active, authzVersion, employeeId }) => ({
      active,
      authzVersion,
      employeeId,
    })),
  ).toEqual([
    { active: 0, authzVersion: 2, employeeId: targetId },
    { active: 0, authzVersion: 2, employeeId: targetId },
  ]);
  const retired = await getEmployee(admin, targetId);
  expect(retired).toMatchObject({
    status: "RETIRED",
    retiredOn: retireDate,
    rowVersion: 2,
  });
  expect(
    (
      await queryEmployees(admin, {
        filters: { status: "RETIRED", employeeNo },
        offset: 0,
        limit: 10,
        sort: [],
      })
    ).rows,
  ).toEqual([expect.objectContaining({ id: targetId, status: "RETIRED" })]);
  const attempt = await saveBatch(admin, {
    requestId: randomUUID(),
    changes: [
      {
        kind: "update",
        rowId: targetId,
        rowVersion: retired.rowVersion,
        values: { status: "ACTIVE" },
      },
    ],
  });
  expect(attempt.result.ok).toBe(false);
  const history = await getRetirement(admin, { employee: "", caseId, page: 1 });
  expect(history.selected).toMatchObject({
    status: "CONFIRMED",
    date: retireDate,
    reason: "가상 퇴직",
    items: expect.arrayContaining([
      expect.objectContaining({
        id: itemId,
        checkedAt: expect.any(String),
        checkedBy: managerId,
      }),
    ]),
  });
  await expect(
    send({ action: "cancel", caseId, rowVersion: rowVersion + 1 }),
  ).rejects.toMatchObject({ status: 409 });

  const work = await readWork(admin, employeeNo, retireDate);
  expect(work.month.find((day) => day.date === "2024-02-13")).toMatchObject({
    scheduled: true,
    planned: 480,
  });
  expect(work.month.find((day) => day.date === "2024-02-14")).toMatchObject({
    scheduled: false,
    planned: 0,
  });
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, managerId),
        eq(auditEvents.action, "retirement.confirm"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audit).toHaveLength(1);
  expect(audit[0].subjectIds).toEqual(
    expect.arrayContaining([caseId, targetId, memberId, altId]),
  );
});
