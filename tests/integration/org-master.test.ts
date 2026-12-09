import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  listDepartments,
  saveDepartment,
} from "../../packages/server/org-master/service";
import {
  getOrganizationOverview,
  updateOrganization,
} from "../../packages/server/organization/service";

const hr = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const manager = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const alternate = randomUUID();
const employee = randomUUID();
const leaveEmployee = randomUUID();
const retiredEmployee = randomUUID();
const ids: string[] = [];
const prefix = randomUUID().slice(0, 8).toUpperCase();

beforeAll(async () => {
  await db.insert(appUsers).values({
    id: alternate,
    issuer: "org-master-test",
    subject: alternate,
    roleCode: "HR_ADMIN",
    dataScope: "ALL",
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .update(organizations)
      .set({ managerEmployeeId: null })
      .where(inArray(organizations.id, ids));
    await tx
      .delete(employees)
      .where(inArray(employees.id, [employee, leaveEmployee, retiredEmployee]));
    await tx.delete(organizations).where(inArray(organizations.id, ids));
    await tx
      .delete(commandResults)
      .where(eq(commandResults.actorId, alternate));
    await tx.delete(appUsers).where(eq(appUsers.id, alternate));
  });
});

function create(code: string, name: string, parentId: string | null = null) {
  return {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    code: prefix + "-" + code,
    name,
    parentId,
  };
}
it("조직 기준과 책임자 버전을 공유하고 재직/휴직 소속 규모를 집계한다", async () => {
  const admin = await resolveActorContext(hr);
  const limited = await resolveActorContext(manager);
  const request = create("P", "검사 상위 부서");
  await expect(listDepartments(limited)).rejects.toMatchObject({ status: 403 });
  await expect(saveDepartment(limited, request)).rejects.toMatchObject({
    status: 403,
  });
  const root = await saveDepartment(admin, request);
  ids.push(root.id);
  expect(await saveDepartment(admin, request)).toEqual(root);
  await expect(
    saveDepartment(admin, { ...request, name: "다른 이름" }),
  ).rejects.toMatchObject({ status: 409 });
  const childRequest = create("C", "검사 하위 부서", root.id);
  const child = await saveDepartment(admin, childRequest);
  ids.push(child.id);
  await expect(
    saveDepartment(admin, { ...childRequest, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    saveDepartment(admin, {
      ...childRequest,
      requestId: randomUUID(),
      id: root.id,
      rowVersion: root.rowVersion,
      code: request.code,
      parentId: child.id,
    }),
  ).rejects.toMatchObject({ status: 422 });
  await db.insert(employees).values(
    [
      { id: employee, status: "ACTIVE", retiredOn: null },
      { id: leaveEmployee, status: "LEAVE", retiredOn: null },
      { id: retiredEmployee, status: "RETIRED", retiredOn: "2024-01-01" },
    ].map((row, index) => ({
      ...row,
      employeeNo: prefix + "-EMP-" + index,
      name: "검사 사원",
      orgId: child.id,
      hireDate: "2021-01-01",
    })),
  );
  const binding = await updateOrganization(admin, {
    requestId: randomUUID(),
    kind: "manager",
    targetId: child.id,
    employeeId: employee,
    rowVersion: child.rowVersion,
  });
  const edit = {
    ...childRequest,
    id: child.id,
    requestId: randomUUID(),
    rowVersion: child.rowVersion,
    code: prefix + "-RENAMED",
    name: "이름 변경 부서",
  };
  await expect(saveDepartment(admin, edit)).rejects.toMatchObject({
    status: 409,
    code: "VERSION_CONFLICT",
  });
  const updated = await saveDepartment(admin, {
    ...edit,
    rowVersion: binding.rowVersion,
  });
  const departments = await listDepartments(admin);
  expect(departments).toContainEqual(
    expect.objectContaining({ id: root.id, directEmployeeCount: 0 }),
  );
  expect(departments).toContainEqual(
    expect.objectContaining({
      id: child.id,
      rowVersion: updated.rowVersion,
      parentId: root.id,
      code: edit.code,
      directEmployeeCount: 2,
    }),
  );
  const directory = await getOrganizationOverview(admin);
  expect(directory.management?.organizations).toContainEqual(
    expect.objectContaining({
      id: child.id,
      name: edit.name,
      managerEmployeeId: employee,
    }),
  );
  const events = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "org.master.save"),
        eq(auditEvents.correlationId, admin.correlationId),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(events).toHaveLength(3);
});

it("서로 다른 관리자의 동시 상위 부서 이동으로도 순환이 생기지 않는다", async () => {
  const leftActor = await resolveActorContext(hr);
  const rightActor = await resolveActorContext(alternate);
  const leftInput = create("L", "검사 왼쪽 부서");
  const rightInput = create("R", "검사 오른쪽 부서");
  const left = await saveDepartment(leftActor, leftInput);
  const right = await saveDepartment(rightActor, rightInput);
  ids.push(left.id, right.id);
  const results = await Promise.allSettled([
    saveDepartment(leftActor, {
      ...leftInput,
      ...left,
      requestId: randomUUID(),
      parentId: right.id,
    }),
    saveDepartment(rightActor, {
      ...rightInput,
      ...right,
      requestId: randomUUID(),
      parentId: left.id,
    }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { status: 422 },
  });
});
