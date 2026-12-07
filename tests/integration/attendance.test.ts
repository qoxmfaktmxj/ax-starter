import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { it, expect, beforeAll, afterAll } from "vitest";
import { db } from "../../packages/server/db";
import {
  appUsers,
  employees,
  organizations,
  attendancePunches,
  auditEvents,
} from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import {
  readAttendance,
  readTeamAttendance,
  recordPunch,
} from "../../packages/server/attendance/service";
const org = randomUUID(),
  other = randomUUID(),
  manager = randomUUID(),
  worker = randomUUID(),
  outsider = randomUUID();
const accounts = [manager, worker, outsider];
beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, other].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "근태 검사 조직",
      })),
    );
    for (const id of accounts) {
      const orgId = id === outsider ? other : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: id.slice(0, 15),
        name: "근태 검사",
        hireDate: "2021-01-01",
      });
      await tx.insert(appUsers).values({
        id,
        employeeId: id,
        orgId,
        issuer: "attendance-test",
        subject: id,
        roleCode: id === manager ? "ORG_MANAGER" : "PURCHASE_REQUESTER",
        dataScope: id === manager ? "ORG" : "SELF",
      });
    }
  });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(attendancePunches)
      .where(inArray(attendancePunches.employeeId, accounts));

    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
    await tx.delete(employees).where(inArray(employees.id, accounts));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, other]));
  });
});
it("동시 출근, 재전송과 감사, 퇴근 선행조건, 휴게, 타인/타조직 조회 경계를 지킨다", async () => {
  const ctx = await resolveActorContext(worker);
  await expect(
    recordPunch(ctx, {
      requestId: randomUUID(),
      kind: "OUT",
      previousId: null,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const cmd = { requestId: randomUUID(), kind: "IN", previousId: null };
  const [a, b] = await Promise.all([
    recordPunch(ctx, cmd),
    recordPunch(ctx, cmd),
  ]);
  expect(a).toEqual(b);
  await expect(
    recordPunch(ctx, { ...cmd, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    recordPunch(ctx, { ...cmd, employeeId: outsider }),
  ).rejects.toMatchObject({ status: 422 });
  const results = await Promise.allSettled(
    ["BREAK", "OUT"].map((kind) =>
      recordPunch(ctx, { requestId: randomUUID(), kind, previousId: a.id }),
    ),
  );
  expect(results.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  const today = await readAttendance(ctx, null);
  expect(today.events).toHaveLength(2);
  expect(
    (
      await db.select().from(auditEvents).where(eq(auditEvents.actorId, worker))
    ).filter((e) => e.action === "attendance.punch"),
  ).toHaveLength(2);
  await expect(readTeamAttendance(ctx, null, null)).rejects.toMatchObject({
    status: 403,
  });
  const roster = await readTeamAttendance(
    await resolveActorContext(manager),
    null,
    null,
  );
  expect(roster.rows.map((r) => r.employeeNo).sort()).toEqual(
    [manager.slice(0, 15), worker.slice(0, 15)].sort(),
  );
  expect(
    roster.rows.find((r) => r.employeeNo === worker.slice(0, 15))?.events,
  ).toHaveLength(2);
  expect(
    (await readAttendance(await resolveActorContext(outsider), null)).events,
  ).toEqual([]);
  await expect(readAttendance(ctx, "9999-01-01")).rejects.toMatchObject({
    status: 422,
  });
  await db.update(appUsers).set({ active: 0 }).where(eq(appUsers.id, worker));
  await expect(recordPunch(ctx, cmd)).rejects.toMatchObject({ status: 403 });
});

it("서울 자정을 넘긴 기록을 조회일과 교차하는 구간만 합산한다", async () => {
  const id = randomUUID();
  const end = randomUUID();
  await db.insert(attendancePunches).values([
    {
      requestId: id,
      employeeId: outsider,
      actorId: outsider,
      orgId: other,
      kind: "IN",
      at: new Date("2025-05-01T23:45:10+09:00"),
    },
    {
      requestId: end,
      employeeId: outsider,
      actorId: outsider,
      orgId: other,
      kind: "OUT",
      previousId: id,
      at: new Date("2025-05-02T00:30:15+09:00"),
    },
  ]);
  const ctx = await resolveActorContext(outsider);
  expect(await readAttendance(ctx, "2025-05-01")).toMatchObject({
    isToday: false,
    canPunch: false,
    workedMinutes: 14,
    state: "working",
    carriedIn: false,
  });
  expect(await readAttendance(ctx, "2025-05-02")).toMatchObject({
    isToday: false,
    canPunch: false,
    workedMinutes: 30,
    state: "off",
    carriedIn: true,
    events: [{ id: end, kind: "OUT" }],
  });
});
