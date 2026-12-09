import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import { myProfile } from "../../packages/server/organization/my-profile";
import {
  changeCorporation,
  readCorporations,
} from "../../packages/server/org-master/corporations";
import {
  corporations,
  corporationAssignments,
} from "../../packages/server/org-master/tables";

it("전사 HR이 법인 원장을 관리하고 부서의 현재/예약 소속과 취소 이력을 기준일별로 조회한다", async () => {
  const hr = await resolveActorContext("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  const manager = await resolveActorContext(
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  );
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const initial = {
    action: "save",
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    code: "C" + suffix,
    name: "가상 법인",
    businessNumber: null,
  };
  const orgId = randomUUID();
  const employeeId = randomUUID(),
    accountId = randomUUID();
  const ids: string[] = [];
  await db
    .insert(organizations)
    .values({ id: orgId, code: "D" + suffix, name: "가상 법인 검증 부서" });
  try {
    await db.insert(employees).values({
      id: employeeId,
      orgId,
      name: "법인 소속 확인용 가상 직원",
      employeeNo: "C-" + suffix,
      hireDate: "2020-01-01",
    });
    await db.insert(appUsers).values({
      id: accountId,
      issuer: "corporation-test",
      subject: accountId,
      roleCode: "ORG_MANAGER",
      dataScope: "ORG",
      orgId,
      employeeId,
    });
    const employee = await resolveActorContext(accountId);
    expect((await myProfile(employee)).profile?.corporation).toBeNull();
    await expect(changeCorporation(manager, initial)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      readCorporations(manager, new URLSearchParams()),
    ).rejects.toMatchObject({ status: 403 });
    const old = await changeCorporation(hr, initial);
    ids.push(old.id);
    expect(await changeCorporation(hr, initial)).toEqual(old);
    await expect(
      changeCorporation(hr, { ...initial, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    const next = await changeCorporation(hr, {
      ...initial,
      requestId: randomUUID(),
      code: "B" + suffix,
    });
    ids.push(next.id);
    await changeCorporation(hr, {
      ...initial,
      id: next.id,
      code: "B" + suffix,
      name: "변경한 법인명",
      rowVersion: 1,
      requestId: randomUUID(),
    });
    await expect(
      changeCorporation(hr, {
        ...initial,
        id: next.id,
        code: "B" + suffix,
        rowVersion: 1,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const first = await changeCorporation(hr, {
      action: "assign",
      requestId: randomUUID(),
      orgId,
      corporationId: old.id,
      previousId: null,
      startsOn: "2020-01-01",
      reason: "기존 인사원장",
    });
    const assign = {
      action: "assign",
      orgId,
      corporationId: next.id,
      previousId: first.id,
      startsOn: "2098-01-01",
      reason: "조직 변경 예정",
    };
    const writes = await Promise.allSettled([
      changeCorporation(hr, { ...assign, requestId: randomUUID() }),
      changeCorporation(hr, { ...assign, requestId: randomUUID() }),
    ]);
    expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(writes.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const read = (asOf: string) =>
      readCorporations(hr, new URLSearchParams({ orgId, asOf }));
    expect(
      (await read("2019-12-31")).departments.find((d) => d.id === orgId)
        ?.corporationId,
    ).toBeNull();
    expect(
      (await read("2097-12-31")).departments.find((d) => d.id === orgId)
        ?.corporationId,
    ).toBe(old.id);
    const planned = await read("2098-01-01");
    expect((await myProfile(employee)).profile?.corporation).toBe(initial.name);
    expect(planned.departments.find((d) => d.id === orgId)?.corporationId).toBe(
      next.id,
    );
    await expect(
      changeCorporation(hr, {
        action: "cancel",
        orgId,
        assignmentId: first.id,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const cancel = {
      action: "cancel",
      requestId: randomUUID(),
      orgId,
      assignmentId: planned.history[0].id,
    };
    expect(await changeCorporation(hr, cancel)).toEqual(
      await changeCorporation(hr, cancel),
    );
    const cancelled = await read("2098-01-01");
    expect(
      cancelled.departments.find((d) => d.id === orgId)?.corporationId,
    ).toBe(old.id);
    expect(cancelled.history[0]).toMatchObject({
      cancelled: true,
      reason: assign.reason,
    });
  } finally {
    await db.delete(appUsers).where(eq(appUsers.id, accountId));
    await db.delete(employees).where(eq(employees.id, employeeId));
    await db
      .delete(corporationAssignments)
      .where(eq(corporationAssignments.orgId, orgId));
    if (ids.length)
      await db.delete(corporations).where(inArray(corporations.id, ids));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }
});
